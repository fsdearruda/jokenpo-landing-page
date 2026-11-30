/**
 * /membros in the browser: pick a plan from the comparison, CPF and WhatsApp masks, check the form and post it to
 * /api/membros. The answer sends the visitor to Mercado Pago (card) or to the subscription page (Pix).
 */
import { initBotId } from 'botid/client/core';
import { registrar } from './analytics';

const root = document.querySelector<HTMLElement>('[data-membros]');
const form = root?.querySelector<HTMLFormElement>('[data-role="form"]');
if (root && form) {
	initBotId({ protect: [{ path: '/api/membros', method: 'POST' }] });
	const $ = <T extends Element = HTMLElement>(selector: string) => form.querySelector<T>(selector)!;
	const errorBox = $('[data-role="erro"]');
	const successBox = $('[data-role="sucesso"]');
	const submit = $<HTMLButtonElement>('[data-role="enviar"]');
	const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
	errorBox.tabIndex = -1;

	const planName = $('[data-role="chosen-plan"]');
	const planPrice = $('[data-role="chosen-price"]');
	const paymentTerms = $('[data-role="payment-terms"]');
	const updateReview = () => {
		const plan = form.querySelector<HTMLInputElement>('input[name="nivel"]:checked');
		const method = form.querySelector<HTMLInputElement>('input[name="forma"]:checked')?.value;
		planName.textContent = plan?.dataset.planName ?? '';
		planPrice.textContent = plan?.dataset.planPrice ?? '';
		const card = method === 'CARTAO';
		const pix = method === 'PIX';
		paymentTerms.textContent = card
			? 'Cartão de crédito. Cobrança automática todo mês até o cancelamento.'
			: pix
				? 'Pix mensal. Você paga a cada mês, sem débito automático.'
				: 'Escolha como você quer pagar.';
		if (!submit.disabled) {
			submit.textContent = card
				? 'Continuar no Mercado Pago'
				: pix
					? 'Continuar para pagar com Pix'
					: 'Continuar para o pagamento';
		}
	};
	// Who is subscribing: a signed-in store customer (e-mail from the account, CPF checked by the server) or a first-timer.
	// Contact fields stay hidden behind the "Já é cliente?" step until one of the two is clear.
	const gate = $('[data-role="gate"]');
	const details = $('[data-role="details"]');
	const newNote = $('[data-role="new-note"]');
	const showDetails = (focusTarget?: HTMLElement) => {
		gate.hidden = true;
		details.hidden = false;
		focusTarget?.focus();
	};
	const params = new URLSearchParams(location.search);
	const preselected = form.querySelector<HTMLInputElement>(`input[name="nivel"][value="${params.get('plano')?.replace(/\D/g, '') ?? ''}"]`);
	if (preselected) preselected.checked = true;
	const loginLink = $<HTMLAnchorElement>('[data-role="gate-login"]');
	loginLink.addEventListener('click', () => {
		const plan = form.querySelector<HTMLInputElement>('input[name="nivel"]:checked')?.value;
		loginLink.href = `/membros/entrar?voltar=assinar${plan ? `&plano=${plan}` : ''}`;
		registrar('assinatura-entrar');
	});
	$('[data-role="gate-new"]').addEventListener('click', () => {
		registrar('assinatura-sem-cadastro');
		showDetails(field('nome'));
	});
	if (params.has('novo')) {
		newNote.hidden = false;
		showDetails();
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
			// the server uses the account e-mail anyway: fill it and keep the field out of the way
			const email = field('email');
			email.value = client.email;
			email.closest<HTMLElement>('.form-field')!.hidden = true;
			$('#m-cpf-ajuda').textContent = 'Use o CPF do seu cadastro na loja.';
			showDetails();
		})
		.catch(() => {
			/* stay on the "Já é cliente?" step */
		});

	form.addEventListener('change', updateReview);
	window.addEventListener('pageshow', (event) => {
		if (event.persisted) submit.disabled = false;
		updateReview();
	});
	updateReview();

	// "Escolher plano" selects that plan in the form and moves there
	root.querySelectorAll<HTMLAnchorElement>('[data-plano]').forEach((link) =>
		link.addEventListener('click', (event) => {
			event.preventDefault();
			const radio = form.querySelector<HTMLInputElement>(`input[name="nivel"][value="${link.dataset.plano}"]`);
			if (radio) radio.checked = true;
			updateReview();
			registrar('assinatura-plano', { nivel: Number(link.dataset.plano) });
			const heading = document.getElementById('assinar-titulo');
			heading?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
			heading?.focus({ preventScroll: true });
		}),
	);

	/** Formats as the visitor types, keeping the caret after the same number of digits (editing mid-field works). */
	const mask = (input: HTMLInputElement, format: (digits: string) => string) =>
		input.addEventListener('input', () => {
			const caret = input.selectionStart ?? input.value.length;
			const digitsBefore = input.value.slice(0, caret).replace(/\D/g, '').length;
			const formatted = format(input.value.replace(/\D/g, ''));
			if (formatted === input.value) return;
			input.value = formatted;
			let pos = 0;
			for (let seen = 0; pos < formatted.length && seen < digitsBefore; pos++) if (/\d/.test(formatted[pos])) seen++;
			input.setSelectionRange(pos, pos);
		});
	mask(field('cpf'), (d) => {
		d = d.slice(0, 11);
		return d.replace(/^(\d{3})(\d)/, '$1.$2').replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1-$2');
	});
	mask(field('telefone'), (d) => {
		// pasted "+55 (84) 9…": drop the country code before cutting to 11 digits
		if (d.length > 11 && d.startsWith('55')) d = d.slice(2);
		d = d.slice(0, 11);
		if (d.length <= 2) return d ? `(${d}` : '';
		// (84) 90000-0000 for mobiles, (84) 3333-4444 for landlines
		const rest = d.slice(2);
		const split = d.length > 10 ? 5 : 4;
		return `(${d.slice(0, 2)}) ${rest.slice(0, split)}${rest.length > split ? `-${rest.slice(split)}` : ''}`;
	});
	// room for a pasted "+55 (84) 9 0000-0000" before the mask trims it
	field('telefone').maxLength = 20;

	const clearError = () => {
		errorBox.hidden = true;
		form.querySelectorAll('[aria-invalid]').forEach((element) => {
			element.removeAttribute('aria-invalid');
			const hintIds = (element.getAttribute('aria-describedby') ?? '').split(/\s+/)
				.filter((id) => id && id !== errorBox.id);
			if (hintIds.length) element.setAttribute('aria-describedby', hintIds.join(' '));
			else element.removeAttribute('aria-describedby');
		});
	};

	const showError = (message: string, name?: string) => {
		successBox.hidden = true;
		errorBox.textContent = message;
		errorBox.hidden = false;
		const target = name ? (form.elements.namedItem(name) as HTMLInputElement | RadioNodeList | null) : null;
		const el = target instanceof RadioNodeList ? (target[0] as HTMLInputElement) : target;
		if (el) {
			el.setAttribute('aria-invalid', 'true');
			el.setAttribute('aria-describedby', [el.getAttribute('aria-describedby'), errorBox.id].filter(Boolean).join(' '));
			el.focus();
		} else {
			errorBox.focus(); // no field to blame: focus the message instead of leaving focus on a disabled button
		}
	};

	form.addEventListener('focusin', () => registrar('assinatura-iniciar'), { once: true });
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		clearError();
		successBox.hidden = true;
		const data = {
			nivel: Number((form.elements.namedItem('nivel') as RadioNodeList).value),
			forma: (form.elements.namedItem('forma') as RadioNodeList).value,
			nome: field('nome').value.trim(),
			cpf: field('cpf').value,
			email: field('email').value.trim(),
			telefone: field('telefone').value,
			aceite: field('aceite').checked,
		};
		if (!data.forma) return showError('Escolha cartão de crédito ou Pix mensal.', 'forma');
		if (data.nome.length < 2) return showError('Informe seu nome completo.', 'nome');
		if (data.cpf.replace(/\D/g, '').length !== 11) return showError('Informe um CPF válido com 11 dígitos.', 'cpf');
		if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) return showError('Informe um e-mail válido.', 'email');
		if (data.telefone.replace(/\D/g, '').length < 10) return showError('Informe um celular válido com DDD.', 'telefone');
		if (!data.aceite) return showError('Confirme os termos da assinatura para continuar.', 'aceite');

		submit.disabled = true;
		submit.textContent = 'Enviando…';
		let leaving = false;
		try {
			const response = await fetch('/api/membros', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify(data),
			});
			const result = (await response.json().catch(() => null)) as {
				redirecionar?: string;
				jaMembro?: boolean;
				erro?: { mensagem?: string; detalhes?: { campo?: string } };
			} | null;
			if (!response.ok || !result) {
				registrar('assinatura-erro', { status: response.status });
				return showError(result?.erro?.mensagem ?? 'Não foi possível concluir a assinatura. Tente novamente.', result?.erro?.detalhes?.campo);
			}
			if (result.jaMembro) {
				successBox.textContent = 'Esse CPF já tem assinatura ativa. Se o e-mail for o cadastrado, enviamos um link de acesso.';
				successBox.hidden = false;
				return;
			}
			if (result.redirecionar) {
				registrar('assinatura-checkout', { nivel: data.nivel, forma: data.forma });
				leaving = true; // keep the button disabled while the browser navigates away
				location.assign(result.redirecionar);
				return;
			}
			showError('Ocorreu um erro inesperado. Tente novamente.');
		} catch {
			showError('Sem conexão com a internet. Verifique sua rede e tente novamente.');
		} finally {
			if (!leaving) {
				submit.disabled = false;
				updateReview();
			}
		}
	});
}
