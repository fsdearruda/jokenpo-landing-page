/** /membros/conta in the browser: generate and follow the monthly Pix, copy the code and cancel. */
type Pix = { status: string; valorCentavos: number; qrCode: string | null; qrCodeBase64: string | null; expiraEm: string | null };

const root = document.querySelector<HTMLElement>('[data-conta]');
if (root) {
	const memberId = root.dataset.conta!;
	const secret = root.dataset.t ?? '';
	const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
	const status = $('[data-role="status"]');
	const generate = $<HTMLButtonElement>('[data-role="gerar"]');
	let timer: number | undefined;
	/** Only react to "paid" or "expired" for a code this page showed (on load the last Pix may be last month's). */
	let watching = false;
	/** Code currently on screen: QR, copy field and status text only change when it changes (no re-announcing). */
	let shownCode: string | null = null;

	const time = (iso: string | null) =>
		iso ? new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Fortaleza' }).format(new Date(iso)) : '';
	const brl = (cents: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
	const post = (path: string) =>
		fetch(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json' },
			// the secret goes in the body, never in a URL that ends up in access logs
			body: JSON.stringify({ id: memberId, t: secret }),
		});
	const readJson = async <T>(response: Response) => (await response.json().catch(() => null)) as T | null;

	const show = (pix: Pix) => {
		const code = $('[data-role="codigo"]');
		if (!code || !status) return;
		if (pix.status === 'PENDENTE' && pix.qrCode) {
			watching = true;
			code.hidden = false;
			if (pix.qrCode === shownCode) return;
			shownCode = pix.qrCode;
			const qr = $<HTMLImageElement>('[data-role="qr"]')!;
			qr.hidden = !pix.qrCodeBase64;
			if (pix.qrCodeBase64) qr.src = `data:image/png;base64,${pix.qrCodeBase64}`;
			$<HTMLTextAreaElement>('[data-role="copia"]')!.value = pix.qrCode;
			status.textContent = `Aguardando o pagamento de ${brl(pix.valorCentavos)}. O código vale até ${time(pix.expiraEm)}; esta página atualiza sozinha.`;
			return;
		}
		if (!watching) return;
		watching = false;
		shownCode = null;
		code.hidden = true;
		if (pix.status === 'APROVADO') {
			status.textContent = 'Pagamento recebido! Seu mês já vale na loja.';
			window.setTimeout(() => location.reload(), 2500);
		} else if (pix.status === 'EXPIRADO') {
			status.textContent = 'O código venceu. Gere outro para pagar.';
		}
	};

	/** Polls every 5 s only while a code is on screen and the tab is visible. */
	async function poll() {
		window.clearTimeout(timer);
		try {
			const response = await post('/api/membros/estado');
			const data = response.ok ? await readJson<{ pix?: Pix | null }>(response) : null;
			if (data?.pix) show(data.pix);
		} catch {
			/* offline: try again on the next tick while watching */
		}
		if (watching && document.visibilityState === 'visible') timer = window.setTimeout(poll, 5_000);
	}

	generate?.addEventListener('click', async () => {
		window.clearTimeout(timer);
		generate.disabled = true;
		const label = generate.textContent;
		generate.textContent = 'Gerando o Pix…';
		try {
			const response = await post('/api/membros/pix');
			const data = await readJson<Pix & { erro?: { mensagem?: string } }>(response);
			if (!response.ok || !data) {
				if (status) status.textContent = data?.erro?.mensagem ?? 'Não deu pra gerar o Pix agora. Tenta de novo em instantes.';
				generate.focus();
				return;
			}
			show(data);
			// focus the copy button: focusing the code field would scroll it to the end
			$<HTMLButtonElement>('[data-role="copiar"]')?.focus();
			if (watching) timer = window.setTimeout(poll, 5_000);
		} catch {
			if (status) status.textContent = 'Sem conexão. Confere sua internet e tenta de novo.';
			generate.focus();
		} finally {
			generate.disabled = false;
			generate.textContent = label;
		}
	});

	let copiedTimer: number | undefined;
	$<HTMLButtonElement>('[data-role="copiar"]')?.addEventListener('click', async (event) => {
		const button = event.currentTarget as HTMLButtonElement;
		const field = $<HTMLTextAreaElement>('[data-role="copia"]')!;
		const copied = $('[data-role="copiado"]');
		try {
			await navigator.clipboard.writeText(field.value);
			button.textContent = 'Copiado!';
			window.clearTimeout(copiedTimer);
			copiedTimer = window.setTimeout(() => (button.textContent = 'Copiar código'), 2_500);
			if (copied) copied.textContent = 'Código copiado. Cola no app do seu banco, na opção Pix copia e cola.';
		} catch {
			field.focus();
			field.select();
			if (copied) copied.textContent = 'Selecionei o código: copie e cole no app do banco.';
		}
	});

	const cancel = $<HTMLButtonElement>('[data-role="cancelar"]');
	cancel?.addEventListener('click', async () => {
		const notice = $('[data-role="cancelar-status"]')!;
		cancel.disabled = true;
		cancel.textContent = 'Cancelando…';
		try {
			const response = await post('/api/membros/cancelar');
			const data = await readJson<{ erro?: { mensagem?: string } }>(response);
			if (!response.ok) {
				notice.textContent = data?.erro?.mensagem ?? 'Não deu pra cancelar agora. Tenta de novo em instantes.';
				cancel.focus();
				return;
			}
			notice.textContent = 'Assinatura cancelada. Mandamos a confirmação por e-mail.';
			window.setTimeout(() => location.reload(), 2000);
		} catch {
			notice.textContent = 'Sem conexão. Confere sua internet e tenta de novo.';
			cancel.focus();
		} finally {
			cancel.disabled = false;
			cancel.textContent = 'Sim, cancelar';
		}
	});

	// Came back with an open Pix (or reloaded the page): show the code again
	if (generate) void poll();
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible' && watching) void poll();
	});
}
