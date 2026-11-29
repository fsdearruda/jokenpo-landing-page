/**
 * /membros in the browser: pick a plan from its card, CPF and WhatsApp masks, check the form and post it to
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

	// "Escolher este plano" selects that plan in the form and moves there
	root.querySelectorAll<HTMLAnchorElement>('[data-plano]').forEach((link) =>
		link.addEventListener('click', (event) => {
			event.preventDefault();
			const radio = form.querySelector<HTMLInputElement>(`input[name="nivel"][value="${link.dataset.plano}"]`);
			if (radio) radio.checked = true;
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
		const rest = d.slice(2);
		if (rest[0] === '9') return `(${d.slice(0, 2)}) 9${rest.length > 1 ? ` ${rest.slice(1, 5)}` : ''}${rest.length > 5 ? `-${rest.slice(5)}` : ''}`;
		return `(${d.slice(0, 2)}) ${rest.slice(0, 4)}${rest.length > 4 ? `-${rest.slice(4)}` : ''}`;
	});
	// room for a pasted "+55 (84) 9 0000-0000" before the mask trims it
	field('telefone').maxLength = 20;

	const showError = (message: string, name?: string) => {
		successBox.hidden = true;
		errorBox.textContent = message;
		errorBox.hidden = false;
		form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
		const target = name ? (form.elements.namedItem(name) as HTMLInputElement | RadioNodeList | null) : null;
		const el = target instanceof RadioNodeList ? (target[0] as HTMLInputElement) : target;
		if (el) {
			el.setAttribute('aria-invalid', 'true');
			el.setAttribute('aria-describedby', 'm-erro');
			el.focus();
		} else {
			errorBox.focus(); // no field to blame: focus the message instead of leaving focus on a disabled button
		}
	};

	form.addEventListener('focusin', () => registrar('assinatura-iniciar'), { once: true });
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		errorBox.hidden = true;
		const data = {
			nivel: Number((form.elements.namedItem('nivel') as RadioNodeList).value),
			forma: (form.elements.namedItem('forma') as RadioNodeList).value,
			nome: field('nome').value.trim(),
			cpf: field('cpf').value,
			email: field('email').value.trim(),
			telefone: field('telefone').value,
			aceite: field('aceite').checked,
		};
		if (data.nome.length < 2) return showError('Coloca seu nome completo.', 'nome');
		if (data.cpf.replace(/\D/g, '').length !== 11) return showError('O CPF tem 11 números.', 'cpf');
		if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) return showError('Coloca um e-mail válido: o link da assinatura chega nele.', 'email');
		if (data.telefone.replace(/\D/g, '').length < 10) return showError('Coloca o telefone com DDD, tipo (84) 9 0000-0000 ou (84) 3333-4444.', 'telefone');
		if (!data.aceite) return showError('Marca que leu como funciona a assinatura.', 'aceite');

		submit.disabled = true;
		submit.textContent = 'Abrindo o pagamento…';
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
				return showError(result?.erro?.mensagem ?? 'Não deu pra assinar agora. Tenta de novo em instantes ou assina no balcão.', result?.erro?.detalhes?.campo);
			}
			if (result.jaMembro) {
				successBox.textContent = 'Esse CPF já tem assinatura. O link dela está no e-mail cadastrado (se você usou o mesmo e-mail, acabamos de mandar de novo).';
				successBox.hidden = false;
				return;
			}
			if (result.redirecionar) {
				registrar('assinatura-checkout', { nivel: data.nivel, forma: data.forma });
				leaving = true; // keep the button disabled while the browser navigates away
				location.assign(result.redirecionar);
				return;
			}
			showError('Resposta inesperada. Tenta de novo em instantes.');
		} catch {
			showError('Sem conexão. Confere sua internet e tenta de novo.');
		} finally {
			if (!leaving) {
				submit.disabled = false;
				submit.textContent = 'Continuar para o pagamento';
			}
		}
	});
}
