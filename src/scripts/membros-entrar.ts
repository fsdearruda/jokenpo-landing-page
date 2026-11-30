/** /membros/entrar in the browser: e-mail or CPF login, PDV customer email linking, and full customer signup. */
import { initBotId } from 'botid/client/core';

const root = document.querySelector<HTMLElement>('[data-entrar]');
const step1Form = root?.querySelector<HTMLFormElement>('[data-role="form"]');
if (root && step1Form) {
	initBotId({
		protect: [
			{ path: '/api/membros/entrar', method: 'POST' },
			{ path: '/api/membros/identificar', method: 'POST' },
			{ path: '/api/membros/completar-email', method: 'POST' },
			{ path: '/api/membros/cadastrar', method: 'POST' },
		],
	});

	const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
	const idInput = $<HTMLInputElement>('#e-identificador');
	const idError = $('#e-identificador-erro');
	const step1Alert = $('[data-role="erro"]');
	const step1Submit = $<HTMLButtonElement>('[data-role="enviar"]');

	const completeForm = $<HTMLFormElement>('[data-role="completar"]');
	const completeTitle = $('[data-role="completar-titulo"]');
	const completeText = $('[data-role="completar-texto"]');
	const completeAlert = $('[data-role="completar-erro"]');
	const phone4Wrap = $('[data-role="phone4-wrap"]');
	const phone4Input = $<HTMLInputElement>('#c-phone4');
	const phone4Error = $('#c-phone4-erro');
	const completeEmailInput = $<HTMLInputElement>('#c-email');
	const completeEmailError = $('#c-email-erro');
	const completeSubmit = $<HTMLButtonElement>('[data-role="completar-enviar"]');

	const signupForm = $<HTMLFormElement>('[data-role="cadastrar"]');
	const signupTitle = $('[data-role="cadastrar-titulo"]');
	const signupAlert = $('[data-role="cadastrar-erro"]');
	const nameInput = $<HTMLInputElement>('#n-nome');
	const nameError = $('#n-nome-erro');
	const cpfInput = $<HTMLInputElement>('#n-cpf');
	const cpfError = $('#n-cpf-erro');
	const signupEmailInput = $<HTMLInputElement>('#n-email');
	const signupEmailError = $('#n-email-erro');
	const phoneInput = $<HTMLInputElement>('#n-telefone');
	const phoneError = $('#n-telefone-erro');
	const signupSubmit = $<HTMLButtonElement>('[data-role="cadastrar-enviar"]');

	const sentPanel = $('[data-role="enviado"]');
	const sentText = $('[data-role="enviado-texto"]');
	const sentTitle = $('[data-role="enviado-titulo"]');

	let activeCpf = '';
	let requiresPhone4 = false;

	const isEmailValid = (email: string) => email.length <= 120 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
	const isCpfValid = (cpf: string) => {
		if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
		const dv = (n: number) => {
			let sum = 0;
			for (let i = 0; i < n; i++) sum += Number(cpf[i]) * (n + 1 - i);
			const r = (sum * 10) % 11;
			return r === 10 ? 0 : r;
		};
		return dv(9) === Number(cpf[9]) && dv(10) === Number(cpf[10]);
	};
	const formatCpf = (digits: string) =>
		digits.length === 11 ? `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}` : digits;

	const showPanel = (panel: 'step1' | 'complete' | 'signup' | 'sent') => {
		step1Form.hidden = panel !== 'step1';
		completeForm.hidden = panel !== 'complete';
		signupForm.hidden = panel !== 'signup';
		sentPanel.hidden = panel !== 'sent';
	};

	const setFieldError = (input: HTMLInputElement, errEl: Element, message: string) => {
		errEl.textContent = message;
		input.toggleAttribute('aria-invalid', Boolean(message));
	};

	const showFormAlert = (alertEl: HTMLElement, message: string) => {
		alertEl.textContent = message;
		alertEl.hidden = false;
		alertEl.focus();
	};

	const postJson = async <T>(url: string, body: unknown) => {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json' },
			body: JSON.stringify(body),
		});
		const data = (await response.json().catch(() => null)) as (T & { erro?: { mensagem?: string } }) | null;
		return { response, data };
	};

	const showSent = (message: string) => {
		sentText.textContent = message;
		showPanel('sent');
		sentTitle.focus();
	};

	step1Form.addEventListener('submit', async (event) => {
		event.preventDefault();
		const raw = idInput.value.trim();
		setFieldError(idInput, idError, '');
		step1Alert.hidden = true;

		const isEmailAttempt = raw.includes('@');
		const cpfDigits = raw.replace(/\D/g, '');
		if (isEmailAttempt) {
			const email = raw.toLowerCase();
			if (!isEmailValid(email)) {
				setFieldError(idInput, idError, 'Digite um e-mail válido.');
				idInput.focus();
				return;
			}
			step1Submit.disabled = true;
			step1Submit.textContent = 'Enviando…';
			try {
				const { response, data } = await postJson<{ ok?: boolean }>('/api/membros/entrar', { email });
				if (response.status === 429) return showFormAlert(step1Alert, 'Muitas tentativas. Aguarde alguns minutos.');
				if (!response.ok) return showFormAlert(step1Alert, data?.erro?.mensagem ?? 'Não foi possível enviar. Tente novamente.');
				showSent(`Se ${email} estiver cadastrado, enviamos um link válido por 15 minutos. Veja também o spam.`);
			} catch {
				showFormAlert(step1Alert, 'Não foi possível enviar. Tente novamente.');
			} finally {
				step1Submit.disabled = false;
				step1Submit.textContent = 'Continuar';
			}
			return;
		}

		if (!isCpfValid(cpfDigits)) {
			setFieldError(idInput, idError, 'Digite um e-mail ou um CPF válido com 11 dígitos.');
			idInput.focus();
			return;
		}

		step1Submit.disabled = true;
		step1Submit.textContent = 'Consultando…';
		try {
			const { response, data } = await postJson<
				| { status: 'LINK_SENT'; maskedEmail: string }
				| { status: 'NEEDS_EMAIL'; firstName: string; hasPhone: boolean }
				| { status: 'NEW_CUSTOMER' }
			>('/api/membros/identificar', { cpf: cpfDigits });

			if (response.status === 429) return showFormAlert(step1Alert, 'Muitas tentativas. Aguarde alguns minutos.');
			if (!response.ok || !data) {
				return showFormAlert(step1Alert, data?.erro?.mensagem ?? 'Não foi possível consultar agora. Tente novamente.');
			}
			activeCpf = cpfDigits;

			if (data.status === 'LINK_SENT') {
				showSent(`Enviamos um link válido por 15 minutos para ${data.maskedEmail}. Confira sua caixa de entrada e o spam.`);
				return;
			}
			if (data.status === 'NEEDS_EMAIL') {
				requiresPhone4 = data.hasPhone;
				completeTitle.textContent = `Olá, ${data.firstName}!`;
				completeText.textContent = data.hasPhone
					? 'Encontramos seu cadastro na loja. Confirme os 4 últimos dígitos do celular e informe seu e-mail para entrar.'
					: 'Encontramos seu cadastro na loja. Informe seu e-mail para receber o link de acesso.';
				phone4Wrap.hidden = !data.hasPhone;
				phone4Input.value = '';
				completeEmailInput.value = '';
				completeAlert.hidden = true;
				setFieldError(phone4Input, phone4Error, '');
				setFieldError(completeEmailInput, completeEmailError, '');
				showPanel('complete');
				(data.hasPhone ? phone4Input : completeEmailInput).focus();
				return;
			}

			// Came from the subscription form: a CPF unknown to the store goes back to it as a new customer.
			const newCustomerUrl = document.querySelector<HTMLElement>('[data-entrar]')?.dataset.newCustomerUrl;
			if (newCustomerUrl) {
				location.assign(newCustomerUrl);
				return;
			}
			cpfInput.value = formatCpf(cpfDigits);
			signupAlert.hidden = true;
			setFieldError(nameInput, nameError, '');
			setFieldError(cpfInput, cpfError, '');
			setFieldError(signupEmailInput, signupEmailError, '');
			setFieldError(phoneInput, phoneError, '');
			showPanel('signup');
			signupTitle.focus();
		} catch {
			showFormAlert(step1Alert, 'Não foi possível consultar agora. Tente novamente.');
		} finally {
			step1Submit.disabled = false;
			step1Submit.textContent = 'Continuar';
		}
	});

	completeForm.addEventListener('submit', async (event) => {
		event.preventDefault();
		completeAlert.hidden = true;
		setFieldError(phone4Input, phone4Error, '');
		setFieldError(completeEmailInput, completeEmailError, '');

		const phoneLast4 = phone4Input.value.replace(/\D/g, '');
		const email = completeEmailInput.value.trim().toLowerCase();
		if (requiresPhone4 && phoneLast4.length !== 4) {
			setFieldError(phone4Input, phone4Error, 'Digite os últimos 4 dígitos do celular.');
			phone4Input.focus();
			return;
		}
		if (!isEmailValid(email)) {
			setFieldError(completeEmailInput, completeEmailError, 'Digite um e-mail válido.');
			completeEmailInput.focus();
			return;
		}

		completeSubmit.disabled = true;
		completeSubmit.textContent = 'Enviando…';
		try {
			const { response, data } = await postJson<{ ok?: boolean }>('/api/membros/completar-email', {
				cpf: activeCpf,
				email,
				...(requiresPhone4 ? { phoneLast4 } : {}),
			});
			if (!response.ok) {
				return showFormAlert(completeAlert, data?.erro?.mensagem ?? 'Não foi possível enviar o link.');
			}
			showSent(`Enviamos um link de confirmação para ${email}. Abra o link para concluir o vínculo e entrar.`);
		} catch {
			showFormAlert(completeAlert, 'Sem conexão. Verifique sua internet e tente novamente.');
		} finally {
			completeSubmit.disabled = false;
			completeSubmit.textContent = 'Enviar link de confirmação';
		}
	});

	signupForm.addEventListener('submit', async (event) => {
		event.preventDefault();
		signupAlert.hidden = true;
		setFieldError(nameInput, nameError, '');
		setFieldError(cpfInput, cpfError, '');
		setFieldError(signupEmailInput, signupEmailError, '');
		setFieldError(phoneInput, phoneError, '');

		const nome = nameInput.value.trim().replace(/\s+/g, ' ');
		const cpf = cpfInput.value.replace(/\D/g, '');
		const email = signupEmailInput.value.trim().toLowerCase();
		let telefone = phoneInput.value.replace(/\D/g, '');
		if (telefone.length >= 12 && telefone.startsWith('55')) telefone = telefone.slice(2);

		if (nome.length < 2) {
			setFieldError(nameInput, nameError, 'Informe seu nome completo.');
			nameInput.focus();
			return;
		}
		if (!isCpfValid(cpf)) {
			setFieldError(cpfInput, cpfError, 'Informe um CPF válido com 11 dígitos.');
			cpfInput.focus();
			return;
		}
		if (!isEmailValid(email)) {
			setFieldError(signupEmailInput, signupEmailError, 'Informe um e-mail válido.');
			signupEmailInput.focus();
			return;
		}
		if (!/^[1-9]{2}9?\d{8}$/.test(telefone)) {
			setFieldError(phoneInput, phoneError, 'Informe um celular válido com DDD.');
			phoneInput.focus();
			return;
		}

		signupSubmit.disabled = true;
		signupSubmit.textContent = 'Enviando…';
		try {
			const { response, data } = await postJson<{ ok?: boolean }>('/api/membros/cadastrar', { nome, cpf, email, telefone });
			if (!response.ok) {
				return showFormAlert(signupAlert, data?.erro?.mensagem ?? 'Não foi possível enviar o link.');
			}
			showSent(`Enviamos um link de confirmação para ${email}. Abra o link para ativar seu cadastro na loja.`);
		} catch {
			showFormAlert(signupAlert, 'Sem conexão. Verifique sua internet e tente novamente.');
		} finally {
			signupSubmit.disabled = false;
			signupSubmit.textContent = 'Enviar link de confirmação';
		}
	});

	const backToStep1 = () => {
		showPanel('step1');
		idInput.focus();
	};
	$('[data-role="reenviar"]').addEventListener('click', backToStep1);
	$('[data-role="voltar-login"]').addEventListener('click', backToStep1);
	$('[data-role="voltar-cadastro"]').addEventListener('click', backToStep1);
}
