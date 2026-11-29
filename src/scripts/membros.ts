/**
 * /membros no navegador: escolher o plano pelo cartão, máscaras de CPF e WhatsApp, conferir o formulário e mandar
 * para /api/membros. A resposta leva ao Mercado Pago (cartão) ou à página da assinatura (Pix).
 */
import { initBotId } from 'botid/client/core';
import { registrar } from './analytics';

const raiz = document.querySelector<HTMLElement>('[data-membros]');
const form = raiz?.querySelector<HTMLFormElement>('[data-role="form"]');
if (raiz && form) {
	initBotId({ protect: [{ path: '/api/membros', method: 'POST' }] });
	const $ = <T extends Element = HTMLElement>(s: string) => form.querySelector<T>(s)!;
	const erro = $('[data-role="erro"]');
	const sucesso = $('[data-role="sucesso"]');
	const enviar = $<HTMLButtonElement>('[data-role="enviar"]');
	const campo = (nome: string) => form.elements.namedItem(nome) as HTMLInputElement;

	// "Quero o Assinatura 2" marca o plano no formulário e leva até ele
	raiz.querySelectorAll<HTMLAnchorElement>('[data-plano]').forEach((a) =>
		a.addEventListener('click', (event) => {
			event.preventDefault();
			const radio = form.querySelector<HTMLInputElement>(`input[name="nivel"][value="${a.dataset.plano}"]`);
			if (radio) radio.checked = true;
			registrar('assinatura-plano', { nivel: Number(a.dataset.plano) });
			const titulo = document.getElementById('assinar-titulo');
			titulo?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
			titulo?.focus({ preventScroll: true });
		}),
	);

	const mascarar = (input: HTMLInputElement, formatar: (digitos: string) => string) =>
		input.addEventListener('input', () => {
			const fimNoFinal = input.selectionStart === input.value.length;
			input.value = formatar(input.value.replace(/\D/g, ''));
			if (fimNoFinal) input.setSelectionRange(input.value.length, input.value.length);
		});
	mascarar(campo('cpf'), (d) => {
		d = d.slice(0, 11);
		return d.replace(/^(\d{3})(\d)/, '$1.$2').replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1-$2');
	});
	mascarar(campo('telefone'), (d) => {
		if (d.length > 11 && d.startsWith('55')) d = d.slice(2);
		d = d.slice(0, 11);
		if (d.length <= 2) return d ? `(${d}` : '';
		const resto = d.slice(2);
		if (resto[0] === '9') return `(${d.slice(0, 2)}) 9${resto.length > 1 ? ` ${resto.slice(1, 5)}` : ''}${resto.length > 5 ? `-${resto.slice(5)}` : ''}`;
		return `(${d.slice(0, 2)}) ${resto.slice(0, 4)}${resto.length > 4 ? `-${resto.slice(4)}` : ''}`;
	});

	const mostrarErro = (mensagem: string, nome?: string) => {
		sucesso.hidden = true;
		erro.textContent = mensagem;
		erro.hidden = false;
		form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
		const alvo = nome ? (form.elements.namedItem(nome) as HTMLInputElement | RadioNodeList | null) : null;
		const el = alvo instanceof RadioNodeList ? (alvo[0] as HTMLInputElement) : alvo;
		if (el) {
			el.setAttribute('aria-invalid', 'true');
			el.setAttribute('aria-describedby', 'm-erro');
			el.focus();
		}
	};

	form.addEventListener('focusin', () => registrar('assinatura-iniciar'), { once: true });
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		erro.hidden = true;
		const dados = {
			nivel: Number((form.elements.namedItem('nivel') as RadioNodeList).value),
			forma: (form.elements.namedItem('forma') as RadioNodeList).value,
			nome: campo('nome').value.trim(),
			cpf: campo('cpf').value,
			email: campo('email').value.trim(),
			telefone: campo('telefone').value,
			aceite: campo('aceite').checked,
		};
		if (dados.nome.length < 2) return mostrarErro('Coloca seu nome completo.', 'nome');
		if (dados.cpf.replace(/\D/g, '').length !== 11) return mostrarErro('O CPF tem 11 números.', 'cpf');
		if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(dados.email)) return mostrarErro('Coloca um e-mail válido: o link da assinatura chega nele.', 'email');
		if (dados.telefone.replace(/\D/g, '').length < 10) return mostrarErro('Coloca um WhatsApp com DDD, tipo (84) 9 0000-0000.', 'telefone');
		if (!dados.aceite) return mostrarErro('Marca que leu como funciona a assinatura.', 'aceite');

		enviar.disabled = true;
		enviar.textContent = 'Abrindo o pagamento…';
		try {
			const resposta = await fetch('/api/membros', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify(dados),
			});
			const r = (await resposta.json().catch(() => null)) as {
				redirecionar?: string;
				jaMembro?: boolean;
				erro?: { mensagem?: string; detalhes?: { campo?: string } };
			} | null;
			if (!resposta.ok || !r) {
				registrar('assinatura-erro', { status: resposta.status });
				return mostrarErro(r?.erro?.mensagem ?? 'Não deu pra assinar agora. Tenta de novo em instantes ou assina no balcão.', r?.erro?.detalhes?.campo);
			}
			if (r.jaMembro) {
				sucesso.textContent = 'Esse CPF já tem assinatura. Mandamos o link dela para o e-mail cadastrado.';
				sucesso.hidden = false;
				return;
			}
			if (r.redirecionar) {
				registrar('assinatura-checkout', { nivel: dados.nivel, forma: dados.forma });
				location.assign(r.redirecionar);
				return;
			}
			mostrarErro('Resposta inesperada. Tenta de novo em instantes.');
		} catch {
			mostrarErro('Sem conexão. Confere sua internet e tenta de novo.');
		} finally {
			enviar.disabled = false;
			enviar.textContent = 'Continuar para o pagamento';
		}
	});
}
