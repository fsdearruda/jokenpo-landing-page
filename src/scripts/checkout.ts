/**
 * The checkout in the browser (src/components/checkout/Checkout.astro), for the shop bag (/loja/finalizar) and for a
 * membership plan (/membros/assinar).
 * Shop. Step 1: contact details create the order (the server prices it and holds the units). Step 2: Mercado Pago's
 * Payment Brick (credit card with installments, debit card, Pix, Mercado Pago balance; no boleto). Card answers right
 * away; Pix shows the QR code here and this page waits for it; Mercado Pago balance goes to Mercado Pago and comes back
 * to the order page.
 * Plan. Step 1: contact details, CPF and the plan rules are checked (nothing saved). Step 2: the Payment Brick with
 * credit card (charged every month) or Pix (first month); paying creates the subscription, then the account page.
 */
import { initBotId } from 'botid/client/core';
import { formatPrice, pixPrice } from '../lib/catalog';
import { registrar } from './analytics';
import { erroDa, gravarPedido, gravarSacola, lerSacola, SACOLA_KEY, type Line } from './sacola';
import { currentSession } from './session';

type Order = {
	id: string;
	numero: number;
	status: string;
	itens: { descricao: string; quantidade: number; totalCentavos: number }[];
	totalCentavos: number;
	couponBp?: number | null;
	totalPixCentavos?: number | null;
	pagarAte?: string | null;
};
type Payment = { status: string; metodo: string; valorCentavos: number; qrCode: string | null; qrCodeBase64: string | null; expiraEm: string | null };
type PayResult = { status: 'APROVADO' | 'PENDENTE' | 'RECUSADO'; mensagem?: string; pagamento: Payment | null };
type BrickSubmit = { selectedPaymentMethod: string; formData: Record<string, unknown> };
type BrickController = { unmount: () => void };
type BrickSettings = {
	initialization: { amount: number; preferenceId?: string; payer?: { email?: string } };
	customization: { paymentMethods: Record<string, string | number> };
	callbacks: { onReady: () => void; onSubmit: (data: BrickSubmit) => Promise<void>; onError: (error: unknown) => void };
};
declare global {
	interface Window {
		MercadoPago?: new (key: string, options: { locale: string }) => { bricks: () => { create: (kind: 'payment', id: string, settings: BrickSettings) => Promise<BrickController> } };
	}
}

const found = document.querySelector<HTMLElement>('[data-checkout]');
if (found) {
	const root = found;
	const isPlan = root.dataset.kind === 'plan';
	const planLevel = Number(root.dataset.planLevel);
	const planPrice = Number(root.dataset.planPrice);
	/** Plan upgrade of a signed-in member: the subscription's payment method, and no contact step. */
	const upgradeMethod = root.dataset.upgrade as 'CARTAO' | 'PIX' | undefined;
	/** Recurring card authorization for a member who paid a discounted first month with a coupon. */
	const isRenewal = root.dataset.renewal === 'true';
	const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
	let storageOk = true;
	try {
		localStorage.getItem(SACOLA_KEY);
	} catch {
		storageOk = false;
	}
	root.dataset.checkoutReady = 'true';
	$('[data-role="carregando"]').hidden = true;
	if (!storageOk && !isPlan) {
		$('[data-role="vazio"]').hidden = true;
		$('[data-role="conteudo"]').hidden = true;
		const bagError = $('[data-role="erro-sacola"]');
		bagError.hidden = false;
		bagError.focus();
	} else {
		initBotId({
			protect: isPlan ? [{ path: '/api/membros', method: 'POST' }] : [{ path: '/api/pdv/pedidos', method: 'POST' }],
		});
		const form = $<HTMLFormElement>('[data-role="dados"]');
	const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
	const formError = $('[data-role="dados-erro"]');
	const continueButton = $<HTMLButtonElement>('[data-role="continuar"]');
	const payWait = $('[data-role="pagamento-espera"]');
	const payError = $('[data-role="pagamento-erro"]');
	const pixBox = $('[data-role="pix"]');
	const SESSION_KEY = 'jokenpo:checkout';

	const bag: Line[] = isPlan ? [] : lerSacola();
	let order: Order | null = null;
	/** Plan: step 1 passed (the contact details are fixed); the shop uses `order` for the same. */
	let planReady = false;
	/** Plan: the sign-up answered with a Pix; the subscription exists and this page waits for the payment. */
	let planPix = false;
	let brick: BrickController | null = null;
	let pollTimer: number | undefined;

	/* Summary: the bag's estimate until the server answers, then the order itself */
	const paintSummary = () => {
		const items = order
			? order.itens.map((i) => [`${i.quantidade}× ${i.descricao}`, i.totalCentavos] as const)
			: bag.map((l) => [`${l.qty}× ${l.title ?? 'Produto'}`, (l.price ?? 0) * l.qty] as const);
		$('[data-role="itens"]').replaceChildren(
			...items.map(([label, cents]) => {
				const li = document.createElement('li');
				li.append(Object.assign(document.createElement('span'), { textContent: label }), Object.assign(document.createElement('span'), { textContent: formatPrice(cents) }));
				return li;
			}),
		);
		const discountBp = Number(root.dataset.descontoPix) || 0;
		const card = order ? order.totalCentavos : items.reduce((sum, [, cents]) => sum + cents, 0);
		// Pix rounds item by item, like the server
		const pix = order ? (order.totalPixCentavos ?? card) : bag.reduce((sum, l) => sum + pixPrice(l.price ?? 0, { descontoPixBp: discountBp }) * l.qty, 0);
		const couponLine = root.querySelector<HTMLElement>('[data-role="linha-cupom"]');
		if (couponLine) {
			if (order?.couponBp) {
				const baseCard = order.itens.reduce((sum, item) => sum + item.totalCentavos, 0);
				$('[data-role="rotulo-cupom"]').textContent = `Cupom (-${(order.couponBp / 100).toLocaleString('pt-BR')}%)`;
				$('[data-role="valor-cupom"]').textContent = `-${formatPrice(Math.max(0, baseCard - order.totalCentavos))}`;
				couponLine.hidden = false;
			} else {
				couponLine.hidden = true;
			}
		}
		$('[data-role="linha-pix"]').hidden = pix >= card;
		$('[data-role="total-pix"]').textContent = formatPrice(pix);
		$('[data-role="total-cartao"]').textContent = formatPrice(card);
		$('[data-role="rotulo-cartao"]').textContent = pix < card ? 'Total no cartão' : 'Total';
	};

	const showFormError = (message: string, name?: string) => {
		form.querySelectorAll('.form-error').forEach((el) => (el.textContent = ''));
		form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
		const input = name ? field(name) : null;
		if (input && !input.closest('[hidden]')) {
			input.setAttribute('aria-invalid', 'true');
			$(`#c-${name}-erro`).textContent = message;
			formError.hidden = true;
			input.focus();
		} else {
			formError.textContent = message;
			formError.hidden = false;
			formError.focus();
		}
	};

	/* Phone mask: (84) 90000-0000 or (84) 3333-4444, keeping the caret after the same digit */
	const phone = field('telefone');
	phone.addEventListener('input', () => {
		const caret = phone.selectionStart ?? phone.value.length;
		const digitsBefore = phone.value.slice(0, caret).replace(/\D/g, '').length;
		let d = phone.value.replace(/\D/g, '');
		if (d.length > 11 && d.startsWith('55')) d = d.slice(2);
		d = d.slice(0, 11);
		const formatted = d.length <= 2 ? (d ? `(${d}` : '') : `(${d.slice(0, 2)}) ${d.length > 10 ? `${d.slice(2, 7)}-${d.slice(7)}` : d.length > 6 ? `${d.slice(2, 6)}-${d.slice(6)}` : d.slice(2)}`;
		if (formatted === phone.value) return;
		phone.value = formatted;
		let pos = 0;
		for (let seen = 0; pos < formatted.length && seen < digitsBefore; pos++) if (/\d/.test(formatted[pos])) seen++;
		phone.setSelectionRange(pos, pos);
	});

	/* Account opt-in (first-time buyers): ticking it asks for the CPF, the one thing an account needs on top of the contact */
	const accountOptIn = root.querySelector<HTMLElement>('[data-role="conta-optin"]');
	const accountCheck = field('criarConta') as HTMLInputElement | null;
	const cpfBox = root.querySelector<HTMLElement>('[data-role="conta-cpf"]');
	const cpf = field('cpf');
	accountCheck?.addEventListener('change', () => {
		cpfBox!.hidden = !accountCheck.checked;
		cpf.required = accountCheck.checked;
		if (accountCheck.checked) cpf.focus();
	});
	cpf.addEventListener('input', () => {
		const d = cpf.value.replace(/\D/g, '').slice(0, 11);
		cpf.value = d.replace(/^(\d{3})(\d)/, '$1.$2').replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d{1,2})$/, '.$1-$2');
	});
	const accountMessages: Record<string, string> = {
		LINK_ENVIADO: 'Enviamos um link para o seu e-mail para ativar sua conta.',
		CONTA_EXISTENTE: 'Você já tem conta. Se o e-mail conferir, enviamos um link de acesso e o pedido aparecerá em Minha conta.',
		FALHOU: 'Seu pedido está garantido, mas não deu para criar a conta agora. Tente depois em Minha conta.',
	};

	/* Who is buying: a signed-in store customer (account e-mail, also enforced by the server) or a first-timer.
	   The contact fields stay behind the "Já é cliente?" step until one of the two is clear. */
	const gate = $('[data-role="gate"]');
	const newNote = $('[data-role="new-note"]');
	const showContactForm = (focusTarget?: HTMLElement) => {
		if (order || planReady) return; // a payment in progress already took over the step
		gate.hidden = true;
		form.hidden = false;
		focusTarget?.focus();
	};
	$('[data-role="gate-new"]').addEventListener('click', async () => {
		await checkoutSession;
		if (!gate.hidden) showContactForm(field('nome'));
	});
	if (new URLSearchParams(location.search).has('novo')) {
		newNote.hidden = false;
		showContactForm();
	}
	const checkoutSession = currentSession()
		.then((data) => {
			const client = data?.cliente;
			if (!client) return;
			// One-tap checkout: the account's contact is used as is (the server fills in the phone); "Alterar dados" types it
			if (client.contato) useSavedContact(client.contato);
			else if (!field('nome').value) field('nome').value = client.firstName;
			$('[data-role="signed-in-name"]').textContent = client.firstName || 'você';
			$('[data-role="signed-in-email"]').textContent = client.maskedEmail;
			$('[data-role="signed-in"]').hidden = false;
			newNote.hidden = true;
			const couponHelp = root.querySelector<HTMLElement>('[data-role="coupon-help"]');
			if (couponHelp) {
				couponHelp.textContent = isPlan
					? 'O desconto vale só no 1º mês; depois segue o valor normal. Uso único por cliente.'
					: 'Desconto aplicado no Pix e no cartão. Uso único por cliente.';
			}
			if (accountOptIn && accountCheck) {
				accountOptIn.hidden = true; // already has an account
				accountCheck.checked = false;
			}
			// the server uses the account e-mail anyway: fill it and keep the field out of the way
			const email = field('email');
			email.value = client.email;
			email.closest<HTMLElement>('.form-field')!.hidden = true;
			showContactForm();
		});

	/* Signed in with a saved contact: name and phone stay out of the way (the server uses the account's) */
	let savedContact: { nome: string; telefone: string } | null = null;
	const contactFields = ['nome', 'telefone'].map((name) => field(name).closest<HTMLElement>('.form-field')!);
	function useSavedContact(contact: { nome: string; telefone: string }) {
		savedContact = contact;
		field('nome').value = contact.nome;
		contactFields.forEach((box) => (box.hidden = true));
		$('[data-role="saved-contact-text"]').textContent = `${contact.nome} · ${contact.telefone}`;
		$('[data-role="saved-contact"]').hidden = false;
	}
	$('[data-role="saved-contact-edit"]').addEventListener('click', () => {
		savedContact = null;
		phone.value = '';
		contactFields.forEach((box) => (box.hidden = false));
		$('[data-role="saved-contact"]').hidden = true;
		field('nome').focus();
	});

	/* Step 1: create the order */
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		await checkoutSession;
		if (continueButton.disabled || order || planReady) return;
		const data = { nome: field('nome').value.trim(), email: field('email').value.trim(), telefone: savedContact ? '' : phone.value.replace(/\D/g, '') };
		if (data.nome.length < 2) return showFormError('Informe seu nome completo.', 'nome');
		if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) return showFormError('Informe um e-mail válido.', 'email');
		if (!savedContact && data.telefone.length < 10) return showFormError('Informe um celular válido com DDD.', 'telefone');
		const wantsAccount = !!accountCheck?.checked && !accountOptIn?.hidden;
		const coupon = field('coupon')?.value.trim() || undefined;
		const cpfDigits = cpf.value.replace(/\D/g, '');
		if ((isPlan || wantsAccount) && cpfDigits.length !== 11) return showFormError('Informe um CPF válido.', 'cpf');
		if (isPlan) return submitPlanDetails({ ...data, cpf: cpfDigits, coupon });
		continueButton.disabled = true;
		continueButton.textContent = 'Enviando…';
		try {
			const response = await fetch('/api/pdv/pedidos', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({
					itens: bag.map((l) => ({ produtoId: l.id, quantidade: l.qty })),
					nomeContato: data.nome,
					telefoneContato: data.telefone,
					emailContato: data.email,
					coupon,
					...(wantsAccount ? { criarConta: { cpf: cpfDigits } } : {}),
				}),
			});
			const body: unknown = await response.json().catch(() => null);
			if (!response.ok) {
				const erro = erroDa(body);
				registrar('pedido-erro', { codigo: erro?.codigo ?? String(response.status) });
				const campo = (erro?.detalhes as { campo?: string } | undefined)?.campo;
				if (erro?.codigo === 'ESTOQUE_INSUFICIENTE' || erro?.codigo === 'ITEM_INVALIDO') {
					return showFormError(`${erro.mensagem ?? ''} Volte para a sacola e ajuste a quantidade.`.trim());
				}
				return showFormError(erro?.mensagem ?? 'Não foi possível concluir o pedido. Tente novamente.', campo);
			}
			order = body as Order;
			const accountResult = (body as { conta?: string }).conta;
			if (accountResult && accountMessages[accountResult]) {
				const status = $('[data-role="conta-status"]');
				status.textContent = accountMessages[accountResult];
				status.hidden = false;
				registrar('conta-checkout', { resultado: accountResult });
			}
			gravarPedido({ id: order.id, numero: order.numero });
			try {
				sessionStorage.setItem(SESSION_KEY, JSON.stringify({ id: order.id, bag: bagKey() }));
			} catch {
				/* storage blocked: a reload starts over */
			}
			registrar('pedido-criado', { revenue: order.totalCentavos / 100, currency: 'BRL' });
			showContactSummary(data);
			paintSummary();
			await startPayment();
		} catch {
			showFormError('Sem conexão com a internet. Verifique sua rede e tente novamente.');
		} finally {
			continueButton.disabled = false;
			continueButton.textContent = 'Continuar para pagamento';
		}
	});

	const bagKey = () => bag.map((l) => `${l.id}:${l.qty}`).sort().join(',');

	const showContactSummary = (data: { nome: string; email: string; telefone: string }) => {
		form.hidden = true;
		const box = $('[data-role="dados-resumo"]');
		box.replaceChildren(
			...[data.nome, data.email, savedContact?.telefone || phone.value || data.telefone].map((text) => Object.assign(document.createElement('div'), { textContent: text })),
		);
		box.hidden = false;
	};

	/* Plan, step 1: the server checks the details (and an active subscription on that CPF) without saving anything */
	type PlanDetails = { nome: string; email: string; telefone: string; cpf: string; coupon?: string; firstMonthCents?: number };
	let planDetails: PlanDetails | null = null;
	async function submitPlanDetails(data: PlanDetails) {
		const accepted = (field('aceite') as HTMLInputElement | null)?.checked === true;
		if (!accepted) return showFormError('Confirme as regras do plano para continuar.', 'aceite');
		continueButton.disabled = true;
		continueButton.textContent = 'Enviando…';
		try {
			const response = await fetch('/api/membros/validar', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ nivel: planLevel, ...data, aceite: true }),
			});
			const body = (await response.json().catch(() => null)) as { ok?: boolean; jaMembro?: boolean; firstMonthCents?: number; discountBp?: number } | null;
			if (!response.ok || !body) {
				const erro = erroDa(body);
				registrar('assinatura-erro', { status: response.status });
				return showFormError(erro?.mensagem ?? 'Não foi possível continuar. Tente novamente.', (erro?.detalhes as { campo?: string } | undefined)?.campo);
			}
			if (body.jaMembro) return showFormError('Este CPF já tem uma assinatura ativa. Se o e-mail for o cadastrado, enviamos um link de acesso.');
			planDetails = { ...data, firstMonthCents: body.firstMonthCents };
			const planCouponSummary = root.querySelector<HTMLElement>('[data-role="resumo-plano-cupom"]');
			if (body.firstMonthCents !== undefined) {
				if (planCouponSummary) {
					$('[data-role="rotulo-primeiro-mes"]').textContent = body.discountBp
						? `1º mês (cupom -${(body.discountBp / 100).toLocaleString('pt-BR')}%)`
						: '1º mês com cupom';
					$('[data-role="valor-primeiro-mes"]').textContent = formatPrice(body.firstMonthCents);
					planCouponSummary.hidden = false;
				}
				payWait.textContent = `1º mês: ${formatPrice(body.firstMonthCents)} · depois: ${formatPrice(planPrice)}/mês. No cartão, o 1º mês é cobrado agora e você ativa a renovação automática em Minha conta.`;
			} else if (planCouponSummary) {
				planCouponSummary.hidden = true;
			}
			planReady = true;
			registrar('assinatura-dados', { nivel: planLevel });
			showContactSummary(data);
			await startPayment();
		} catch {
			showFormError('Sem conexão com a internet. Verifique sua rede e tente novamente.');
		} finally {
			continueButton.disabled = false;
			continueButton.textContent = 'Continuar para pagamento';
		}
	}

	/* Step 2: Payment Brick */
	const loadSdk = () =>
		new Promise<void>((resolve, reject) => {
			if (window.MercadoPago) return resolve();
			const script = document.createElement('script');
			script.src = 'https://sdk.mercadopago.com/js/v2';
			script.onload = () => resolve();
			script.onerror = () => reject(new Error('sdk'));
			document.head.append(script);
		});

	const showPayError = (message: string) => {
		payError.textContent = message;
		payError.hidden = false;
		payError.focus();
	};

	/** Mounts the Payment Brick. After a failure (`keepError`), the message stays on screen and keeps the focus. */
	async function startPayment(keepError = false) {
		if (!order && !planReady) return;
		payWait.hidden = planDetails?.firstMonthCents === undefined && !isRenewal;
		pixBox.hidden = true;
		if (!keepError) {
			payError.hidden = true;
			$('#pagamento-titulo').focus();
		}
		// Mercado Pago balance needs a Checkout Pro preference; without it the Brick shows the other methods.
		// A plan has no balance option: a subscription is charged on a card or paid by Pix every month.
		const preference = order
			? fetch(`/api/pdv/pedidos/${order.id}/carteira`, { method: 'POST', headers: { accept: 'application/json' } })
					.then((r) => (r.ok ? (r.json() as Promise<{ preferenciaId?: string }>) : null))
					.then((b) => b?.preferenciaId)
					.catch(() => undefined)
			: Promise.resolve(undefined);
		try {
			brick?.unmount();
			brick = null;
			const settings: BrickSettings = {
				initialization: {
					amount: (order ? order.totalCentavos : isRenewal ? planPrice : (planDetails?.firstMonthCents ?? planPrice)) / 100,
					payer: { email: field('email')?.value.trim() || root.dataset.payerEmail || '' },
				},
				customization: {
					paymentMethods: order
						? { creditCard: 'all', debitCard: 'all', bankTransfer: 'all', maxInstallments: 12 }
						: upgradeMethod === 'CARTAO' || isRenewal
							? { creditCard: 'all', maxInstallments: 1 }
							: upgradeMethod === 'PIX'
								? { bankTransfer: 'all' }
								: { creditCard: 'all', bankTransfer: 'all', maxInstallments: 1 },
				},
				callbacks: {
					onReady: () => {},
					onSubmit: (data) => pay(data),
					onError: (error) => console.error('[checkout] Payment Brick', error),
				},
			};
			const preferenceId = await preference;
			if (preferenceId) {
				settings.initialization.preferenceId = preferenceId;
				settings.customization.paymentMethods.mercadoPago = 'all';
			}
			if (root.dataset.sandboxMp && import.meta.env.DEV) {
				const { mountFakeBrick } = await import('./fake-brick');
				brick = mountFakeBrick($('[data-role="brick"]'), settings, root.dataset.sandboxMp);
				return;
			}
			await loadSdk();
			const mp = new window.MercadoPago!(root.dataset.mpKey!, { locale: 'pt-BR' });
			brick = await mp.bricks().create('payment', 'paymentBrick_container', settings);
		} catch {
			showPayError('Não foi possível carregar as formas de pagamento. Tente novamente.');
		}
	}

	async function pay({ selectedPaymentMethod, formData }: BrickSubmit) {
		if (isPlan) return payPlan({ selectedPaymentMethod, formData });
		if (!order) return;
		payError.hidden = true;
		// Mercado Pago balance: the Brick takes the customer to Mercado Pago (the order page picks it up on return)
		if (selectedPaymentMethod === 'wallet_purchase') {
			registrar('pagamento-iniciar', { metodo: 'carteira' });
			return;
		}
		registrar('pagamento-iniciar', { metodo: selectedPaymentMethod });
		let result: PayResult | null = null;
		try {
			const response = await fetch(`/api/pdv/pedidos/${order.id}/pagamento`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ selectedPaymentMethod, formData }),
			});
			const body: unknown = await response.json().catch(() => null);
			if (!response.ok) {
				showPayError(erroDa(body)?.mensagem ?? 'Não foi possível processar o pagamento. Tente novamente.');
				await startPayment(true);
				return;
			}
			result = body as PayResult;
		} catch {
			showPayError('Sem conexão com a internet. Verifique sua rede e tente novamente.');
			await startPayment(true);
			return;
		}
		if (result.status === 'RECUSADO') {
			registrar('pagamento-recusado', { metodo: selectedPaymentMethod });
			showPayError(result.mensagem ?? 'Pagamento recusado. Tente outro cartão ou escolha o Pix.');
			await startPayment(true); // a card token works once: a fresh form for the next try
			return;
		}
		if (result.status === 'PENDENTE' && result.pagamento?.metodo === 'PIX' && result.pagamento.qrCode) {
			brick?.unmount();
			brick = null;
			showPix(result.pagamento);
			return;
		}
		// approved, or a card in review: the order page follows it from here
		finish();
	}

	/* Plan, step 2: paying creates the subscription. Card: authorized with the Brick's token, then the account page.
	   Pix: the first month's code shows here and this page waits for it. */
	async function payPlan({ selectedPaymentMethod, formData }: BrickSubmit) {
		if (!planDetails && !upgradeMethod && !isRenewal) return;
		payError.hidden = true;
		const pix = !isRenewal && selectedPaymentMethod === 'bank_transfer';
		registrar('pagamento-iniciar', { metodo: selectedPaymentMethod, assinatura: true, troca: !!upgradeMethod, renovacao: isRenewal });
		const payment = { forma: pix ? 'PIX' : 'CARTAO', ...(pix ? {} : { cartao: { token: formData.token }, ...(planDetails?.coupon ? { firstPayment: { selectedPaymentMethod, formData } } : {}) }) };
		try {
			const response = isRenewal
				? await fetch('/api/membros/renewal', {
						method: 'POST',
						headers: { 'content-type': 'application/json', accept: 'application/json' },
						body: JSON.stringify({ cartao: { token: formData.token } }),
					})
				: upgradeMethod
					? await fetch('/api/membros/trocar', {
							method: 'POST',
							headers: { 'content-type': 'application/json', accept: 'application/json' },
							body: JSON.stringify({ nivel: planLevel, ...payment }),
						})
					: await fetch('/api/membros', {
							method: 'POST',
							headers: { 'content-type': 'application/json', accept: 'application/json' },
							body: JSON.stringify({ nivel: planLevel, ...planDetails, aceite: true, checkout: true, ...payment }),
						});
			const body = (await response.json().catch(() => null)) as { redirecionar?: string; pix?: Payment; jaMembro?: boolean } | null;
			if (!response.ok || !body) {
				const erro = erroDa(body);
				registrar(erro?.codigo === 'PAGAMENTO_RECUSADO' ? 'pagamento-recusado' : 'assinatura-erro', { metodo: selectedPaymentMethod });
				showPayError(erro?.mensagem ?? 'Não foi possível processar o pagamento. Tente novamente.');
				await startPayment(true); // a card token works once: a fresh form for the next try
				return;
			}
			if (body.jaMembro) {
				showPayError('Este CPF já tem uma assinatura ativa. Se o e-mail for o cadastrado, enviamos um link de acesso.');
				return;
			}
			registrar(upgradeMethod ? 'assinatura-troca' : isRenewal ? 'assinatura-renovacao' : 'assinatura-checkout', { nivel: planLevel, forma: pix ? 'PIX' : 'CARTAO' });
			if (pix && body.pix?.qrCode) {
				planPix = true;
				brick?.unmount();
				brick = null;
				showPix(body.pix);
				return;
			}
			let destination = upgradeMethod ? '/conta?pago=troca' : isRenewal ? '/conta?pago=renovacao' : '/conta?pago=cartao';
			if (body.redirecionar) {
				try {
					const parsed = new URL(body.redirecionar, location.origin);
					if (parsed.origin === location.origin) destination = parsed.pathname + parsed.search;
				} catch {
					/* keep default destination */
				}
			}
			location.assign(destination);
		} catch {
			showPayError('Sem conexão com a internet. Verifique sua rede e tente novamente.');
			await startPayment(true);
		}
	}

	function showPix(p: Payment) {
		pixBox.hidden = false;
		const img = $<HTMLImageElement>('[data-role="pix-qr"]');
		img.hidden = !p.qrCodeBase64;
		if (p.qrCodeBase64) img.src = `data:image/png;base64,${p.qrCodeBase64}`;
		$<HTMLTextAreaElement>('[data-role="pix-codigo"]').value = p.qrCode ?? '';
		const until = p.expiraEm ? new Date(p.expiraEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Fortaleza' }) : null;
		$('[data-role="pix-status"]').textContent = isPlan
			? 'Pague o Pix para ativar seu plano. Esta tela atualiza sozinha.'
			: until
				? `Pague ${formatPrice(p.valorCentavos)} até ${until}. Esta tela atualiza sozinha após a confirmação.`
				: `Pague ${formatPrice(p.valorCentavos)}. Esta tela atualiza sozinha após a confirmação.`;
		$<HTMLButtonElement>('[data-role="pix-copiar"]').focus();
		window.clearTimeout(pollTimer);
		pollTimer = window.setTimeout(poll, 4_000);
	}

	async function poll() {
		if (isPlan) return pollPlan();
		if (!order) return;
		try {
			const response = await fetch(`/api/pdv/pedidos/${order.id}`, { headers: { accept: 'application/json' } });
			if (response.ok) {
				const body = (await response.json()) as Order & { pagamento: Payment | null };
				if (body.status === 'PAGO' || body.pagamento?.status === 'APROVADO') return finish();
				if (body.status !== 'AGUARDANDO_PAGAMENTO') return finish(); // expired or closed: the order page explains
				if (body.pagamento?.status === 'EXPIRADO') {
					showPayError('O código Pix expirou. Escolha a forma de pagamento novamente.');
					await startPayment(true);
					return;
				}
			}
		} catch {
			/* offline: try again */
		}
		pollTimer = window.setTimeout(poll, document.visibilityState === 'visible' ? 4_000 : 15_000);
	}

	/* Plan: the subscription page's own status call (the sign-up opened the member session) */
	async function pollPlan() {
		if (!planPix) return;
		try {
			const response = await fetch('/api/membros/estado', { method: 'POST', headers: { accept: 'application/json' } });
			if (response.ok) {
				const body = (await response.json()) as { membro: { status: string }; pix: Payment | null };
				// an upgrading member is already active: only the new plan's Pix tells it was paid
				if ((!upgradeMethod && body.membro.status === 'ATIVA') || body.pix?.status === 'APROVADO') {
					return location.assign(upgradeMethod ? '/conta?pago=troca' : '/conta?pago=pix');
				}
				if (body.pix?.status === 'EXPIRADO') {
					// the subscription stays pending: the account page generates a new code
					return location.assign('/conta');
				}
			}
		} catch {
			/* offline: try again */
		}
		pollTimer = window.setTimeout(poll, document.visibilityState === 'visible' ? 4_000 : 15_000);
	}

	function finish() {
		if (!order) return;
		window.clearTimeout(pollTimer);
		gravarSacola([]);
		try {
			sessionStorage.removeItem(SESSION_KEY);
		} catch {
			/* nothing to clear */
		}
		location.assign(`/loja/pedido?id=${order.id}`);
	}

	let copiedTimer: number | undefined;
	$<HTMLButtonElement>('[data-role="pix-copiar"]').addEventListener('click', async (event) => {
		const button = event.currentTarget as HTMLButtonElement;
		const code = $<HTMLTextAreaElement>('[data-role="pix-codigo"]');
		try {
			await navigator.clipboard.writeText(code.value);
			button.textContent = 'Código copiado';
			window.clearTimeout(copiedTimer);
			copiedTimer = window.setTimeout(() => (button.textContent = 'Copiar código'), 2_500);
		} catch {
			code.focus();
			code.select();
		}
	});
	$('[data-role="trocar"]').addEventListener('click', () => {
		window.clearTimeout(pollTimer);
		// Plan with a Pix on screen: the subscription already exists; a new payment replaces it (same CPF)
		planPix = false;
		void startPayment();
	});

	/* Start: empty bag, a fresh checkout, or the same bag coming back to an order still waiting for payment */
	const resume = async () => {
		try {
			const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null') as { id?: string; bag?: string } | null;
			if (!saved?.id || saved.bag !== bagKey()) return;
			const response = await fetch(`/api/pdv/pedidos/${saved.id}`, { headers: { accept: 'application/json' } });
			if (!response.ok) return;
			const body = (await response.json()) as Order & { pagamento: Payment | null };
			if (body.status === 'PAGO') {
				order = body;
				return finish();
			}
			if (body.status !== 'AGUARDANDO_PAGAMENTO') return;
			order = body;
			paintSummary();
			form.hidden = true;
			gate.hidden = true;
			const box = $('[data-role="dados-resumo"]');
			box.textContent = `Pedido #${body.numero}`;
			box.hidden = false;
			if (body.pagamento?.status === 'PENDENTE' && body.pagamento.metodo === 'PIX' && body.pagamento.qrCode) {
				payWait.hidden = true;
				showPix(body.pagamento);
			} else {
				await startPayment();
			}
		} catch {
			/* start over */
		}
	};

	if (isPlan) {
		$('[data-role="conteudo"]').hidden = false;
		if (upgradeMethod || isRenewal) {
			// the member is known: straight to the payment
			planReady = true;
			void startPayment();
		}
	} else if (bag.length === 0) {
		$('[data-role="vazio"]').hidden = false;
		$('[data-role="conteudo"]').hidden = true;
	} else {
		$('[data-role="conteudo"]').hidden = false;
		paintSummary();
		void resume();
	}
	}
}
