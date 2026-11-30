/** /membros/entrar in the browser: asks for the access link and shows the "check your e-mail" state. */
import { initBotId } from 'botid/client/core';

const root = document.querySelector<HTMLElement>('[data-entrar]');
const form = root?.querySelector<HTMLFormElement>('[data-role="form"]');
if (root && form) {
	initBotId({ protect: [{ path: '/api/membros/entrar', method: 'POST' }] });
	const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
	const input = $<HTMLInputElement>('#e-email');
	const fieldError = $('#e-email-erro');
	const alert = $('[data-role="erro"]');
	const submit = $<HTMLButtonElement>('[data-role="enviar"]');
	const sent = $('[data-role="enviado"]');

	const showError = (message: string, field = false) => {
		fieldError.textContent = field ? message : '';
		input.toggleAttribute('aria-invalid', field);
		alert.hidden = field;
		if (!field) {
			alert.textContent = message;
			alert.focus();
		} else input.focus();
	};

	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		const email = input.value.trim().toLowerCase();
		fieldError.textContent = '';
		input.removeAttribute('aria-invalid');
		alert.hidden = true;
		if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return showError('Digite um e-mail válido.', true);
		submit.disabled = true;
		submit.textContent = 'Enviando...';
		try {
			const response = await fetch('/api/membros/entrar', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ email }),
			});
			if (response.status === 429) return showError('Muitas tentativas. Aguarde alguns minutos.');
			if (response.status === 400) return showError('Digite um e-mail válido.', true);
			if (!response.ok) return showError('Não foi possível enviar. Tente novamente.');
			$('[data-role="enviado-texto"]').textContent = `Se ${email} estiver cadastrado, enviamos um link válido por 15 minutos. Veja também o spam.`;
			form.hidden = true;
			sent.hidden = false;
			$('[data-role="enviado-titulo"]').focus();
		} catch {
			showError('Não foi possível enviar. Tente novamente.');
		} finally {
			submit.disabled = false;
			submit.textContent = 'Enviar link';
		}
	});

	$('[data-role="reenviar"]').addEventListener('click', () => {
		sent.hidden = true;
		form.hidden = false;
		input.focus();
	});
}
