/**
 * /loja/finalizar in the browser. Step 1: contact details create the order (the server prices it and holds the
 * units). Step 2: Mercado Pago's Payment Brick (credit card with installments, debit card, Pix, Mercado Pago balance;
 * no boleto). Card answers right away; Pix shows the QR code here and this page waits for it; Mercado Pago balance
 * goes to Mercado Pago and comes back to the order page.
 */
import { initBotId } from 'botid/client/core';
import { formatPrice, pixPrice } from '../lib/catalog';
import { registrar } from './analytics';
import { erroDa, gravarPedido, gravarSacola, lerSacola, SACOLA_KEY, type Line } from './sacola';

type Order = {
	id: string;
	numero: number;
	status: string;
	itens: { descricao: string; quantidade: number; totalCentavos: number }[];
	totalCentavos: number;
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
	const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
	let storageOk = true;
	try {
		localStorage.getItem(SACOLA_KEY);
	} catch {
		storageOk = false;
	}
	root.dataset.checkoutReady = 'true';
	$('[data-role="carregando"]').hidden = true;
	if (!storageOk) {
		$('[data-role="vazio"]').hidden = true;
		$('[data-role="conteudo"]').hidden = true;
		const bagError = $('[data-role="erro-sacola"]');
		bagError.hidden = false;
		bagError.focus();
	} else {
		initBotId({ protect: [{ path: '/api/pdv/pedidos', method: 'POST' }] });
		const form = $<HTMLFormElement>('[data-role="dados"]');
	const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
	const formError = $('[data-role="dados-erro"]');
	const continueButton = $<HTMLButtonElement>('[data-role="continuar"]');
	const payWait = $('[data-role="pagamento-espera"]');
	const payError = $('[data-role="pagamento-erro"]');
	const pixBox = $('[data-role="pix"]');
	const SESSION_KEY = 'jokenpo:checkout';

	const bag: Line[] = lerSacola();
	let order: Order | null = null;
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
		$('[data-role="linha-pix"]').hidden = pix >= card;
		$('[data-role="total-pix"]').textContent = formatPrice(pix);
		$('[data-role="total-cartao"]').textContent = formatPrice(card);
		$('[data-role="rotulo-cartao"]').textContent = pix < card ? 'Total no cartão' : 'Total';
	};

	const showFormError = (message: string, name?: string) => {
		form.querySelectorAll('.form-error').forEach((el) => (el.textContent = ''));
		form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
		const input = name ? field(name) : null;
		if (input) {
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
	const accountOptIn = $('[data-role="conta-optin"]');
	const accountCheck = field('criarConta');
	const cpfBox = $('[data-role="conta-cpf"]');
	const cpf = field('cpf');
	accountCheck.addEventListener('change', () => {
		cpfBox.hidden = !accountCheck.checked;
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
		if (order) return; // an order waiting for payment already took over the step
		gate.hidden = true;
		form.hidden = false;
		focusTarget?.focus();
	};
	$('[data-role="gate-new"]').addEventListener('click', () => showContactForm(field('nome')));
	if (new URLSearchParams(location.search).has('novo')) {
		newNote.hidden = false;
		showContactForm();
	}
	fetch('/api/membros/sessao', { headers: { accept: 'application/json' } })
		.then((response) => (response.ok ? response.json() : null))
		.then((data: { cliente?: { firstName: string; email: string; maskedEmail: string } | null } | null) => {
			const client = data?.cliente;
			if (!client) return;
			$('[data-role="signed-in-name"]').textContent = client.firstName || 'você';
			$('[data-role="signed-in-email"]').textContent = client.maskedEmail;
			$('[data-role="signed-in"]').hidden = false;
			newNote.hidden = true;
			accountOptIn.hidden = true; // already has an account
			accountCheck.checked = false;
			// the server uses the account e-mail anyway: fill it and keep the field out of the way
			const email = field('email');
			email.value = client.email;
			email.closest<HTMLElement>('.form-field')!.hidden = true;
			showContactForm();
		})
		.catch(() => {
			/* stay on the "Já é cliente?" step */
		});

	/* Step 1: create the order */
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		const data = { nome: field('nome').value.trim(), email: field('email').value.trim(), telefone: phone.value.replace(/\D/g, '') };
		if (data.nome.length < 2) return showFormError('Informe seu nome completo.', 'nome');
		if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) return showFormError('Informe um e-mail válido.', 'email');
		if (data.telefone.length < 10) return showFormError('Informe um celular válido com DDD.', 'telefone');
		const wantsAccount = accountCheck.checked && !accountOptIn.hidden;
		const cpfDigits = cpf.value.replace(/\D/g, '');
		if (wantsAccount && cpfDigits.length !== 11) return showFormError('Informe um CPF válido.', 'cpf');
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
			...[data.nome, data.email, phone.value || data.telefone].map((text) => Object.assign(document.createElement('div'), { textContent: text })),
		);
		box.hidden = false;
	};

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
		if (!order) return;
		payWait.hidden = true;
		pixBox.hidden = true;
		if (!keepError) {
			payError.hidden = true;
			$('#pagamento-titulo').focus();
		}
		// Mercado Pago balance needs a Checkout Pro preference; without it the Brick shows the other methods
		const preference = fetch(`/api/pdv/pedidos/${order.id}/carteira`, { method: 'POST', headers: { accept: 'application/json' } })
			.then((r) => (r.ok ? (r.json() as Promise<{ preferenciaId?: string }>) : null))
			.then((b) => b?.preferenciaId)
			.catch(() => undefined);
		try {
			brick?.unmount();
			brick = null;
			const settings: BrickSettings = {
				initialization: { amount: order.totalCentavos / 100, payer: { email: field('email').value.trim() } },
				customization: { paymentMethods: { creditCard: 'all', debitCard: 'all', bankTransfer: 'all', maxInstallments: 12 } },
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

	function showPix(p: Payment) {
		pixBox.hidden = false;
		const img = $<HTMLImageElement>('[data-role="pix-qr"]');
		img.hidden = !p.qrCodeBase64;
		if (p.qrCodeBase64) img.src = `data:image/png;base64,${p.qrCodeBase64}`;
		$<HTMLTextAreaElement>('[data-role="pix-codigo"]').value = p.qrCode ?? '';
		const until = p.expiraEm ? new Date(p.expiraEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Fortaleza' }) : null;
		$('[data-role="pix-status"]').textContent = until
			? `Pague ${formatPrice(p.valorCentavos)} até ${until}. Esta tela atualiza sozinha após a confirmação.`
			: `Pague ${formatPrice(p.valorCentavos)}. Esta tela atualiza sozinha após a confirmação.`;
		$<HTMLButtonElement>('[data-role="pix-copiar"]').focus();
		window.clearTimeout(pollTimer);
		pollTimer = window.setTimeout(poll, 4_000);
	}

	async function poll() {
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

	if (bag.length === 0) {
		$('[data-role="vazio"]').hidden = false;
		$('[data-role="conteudo"]').hidden = true;
	} else {
		$('[data-role="conteudo"]').hidden = false;
		paintSummary();
		void resume();
	}
	}
}
