/** /conta in the browser: Pix renewal, plan change, subscription cancellation, and table/boardgame reservations. */
import { initBotId } from 'botid/client/core';

type Pix = { status: string; valorCentavos: number; qrCode: string | null; qrCodeBase64: string | null; expiraEm: string | null };

const root = document.querySelector<HTMLElement>('[data-conta]');
if (root) {
	initBotId({
		protect: [
			{ path: '/api/membros/reservas', method: 'POST' },
			{ path: '/api/membros/reservas/cancelar', method: 'POST' },
		],
	});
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
	const post = (path: string, body?: unknown) =>
		fetch(path, {
			method: 'POST',
			headers: {
				accept: 'application/json',
				...(body !== undefined ? { 'content-type': 'application/json' } : {}),
			},
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
	/** Session ended (cookie expired or another tab signed out): back to the login page. */
	const checkSession = (response: Response) => {
		if (response.status === 401) location.assign('/membros/entrar');
		return response;
	};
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
			status.textContent = `Pague ${brl(pix.valorCentavos)} até ${time(pix.expiraEm)}. Esta página atualiza sozinha após a confirmação.`;
			return;
		}
		if (!watching) return;
		watching = false;
		shownCode = null;
		code.hidden = true;
		if (pix.status === 'APROVADO') {
			status.textContent = 'Pagamento confirmado. Seu mês já está ativo.';
			window.setTimeout(() => location.reload(), 2500);
		} else if (pix.status === 'EXPIRADO') {
			status.textContent = 'O código Pix expirou. Gere um novo código abaixo.';
		}
	};

	/** Polls every 5 s only while a code is on screen and the tab is visible. */
	async function poll() {
		window.clearTimeout(timer);
		try {
			const response = checkSession(await post('/api/membros/estado'));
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
		generate.textContent = 'Gerando Pix...';
		try {
			const response = checkSession(await post('/api/membros/pix'));
			const data = await readJson<Pix & { erro?: { mensagem?: string } }>(response);
			if (!response.ok || !data) {
				if (status) status.textContent = data?.erro?.mensagem ?? 'Não foi possível gerar o Pix. Tente novamente.';
				generate.focus();
				return;
			}
			show(data);
			// focus the copy button: focusing the code field would scroll it to the end
			$<HTMLButtonElement>('[data-role="copiar"]')?.focus();
			if (watching) timer = window.setTimeout(poll, 5_000);
		} catch {
			if (status) status.textContent = 'Sem conexão com a internet. Verifique sua rede.';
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
			button.textContent = 'Código copiado';
			window.clearTimeout(copiedTimer);
			copiedTimer = window.setTimeout(() => (button.textContent = 'Copiar código'), 2_500);
			if (copied) copied.textContent = 'Código copiado';
		} catch {
			field.focus();
			field.select();
			if (copied) copied.textContent = '';
		}
	});

	const cancel = $<HTMLButtonElement>('[data-role="cancelar"]');
	const cancellation = $<HTMLDetailsElement>('[data-role="cancelar-assinatura"]');
	const keepMembership = $<HTMLButtonElement>('[data-role="manter-assinatura"]');
	const cancelStatus = $('[data-role="cancelar-status"]');
	if (cancel && cancellation && keepMembership && cancelStatus) {
		keepMembership.addEventListener('click', () => {
			cancellation.open = false;
			cancelStatus.textContent = '';
			cancellation.querySelector('summary')?.focus();
		});
		cancel.addEventListener('click', async () => {
			cancel.disabled = true;
			keepMembership.disabled = true;
			cancel.textContent = 'Cancelando…';
			cancelStatus.textContent = 'Cancelando assinatura…';
			try {
				const response = checkSession(await post('/api/membros/cancelar'));
				if (response.ok) {
					cancelStatus.textContent = 'Assinatura cancelada.';
					history.replaceState(history.state, '', '/conta#plano-titulo');
					location.reload();
					return;
				}
				const data = await readJson<{ erro?: { mensagem?: string } }>(response);
				cancelStatus.textContent = data?.erro?.mensagem ?? 'Não foi possível cancelar. Tente novamente.';
			} catch {
				cancelStatus.textContent = 'Sem conexão com a internet. Verifique sua rede e tente novamente.';
			}
			cancel.disabled = false;
			keepMembership.disabled = false;
			cancel.textContent = 'Confirmar cancelamento';
			if (cancellation.open) cancel.focus();
		});
	}

	// Came back with an open Pix (or reloaded the page): show the code again
	if (generate) void poll();
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible' && watching) void poll();
	});

	const cardPending = $('[data-card-pending="true"]');
	if (cardPending) {
		let cardTimer: number | undefined;
		const checkCardStatus = async () => {
			window.clearTimeout(cardTimer);
			try {
				const response = checkSession(await post('/api/membros/estado'));
				const data = response.ok ? await readJson<{ membro?: { status: string } }>(response) : null;
				if (data?.membro && data.membro.status !== 'PENDENTE') {
					location.reload();
					return;
				}
			} catch {
				/* offline: retry on the next tick */
			}
			if (document.visibilityState === 'visible') cardTimer = window.setTimeout(checkCardStatus, 5_000);
		};
		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible') void checkCardStatus();
		});
		cardTimer = window.setTimeout(checkCardStatus, 5_000);
	}

	// Links to /conta#reservar open the (collapsed) reservation form
	const reservationToggle = $<HTMLDetailsElement>('[data-role="reserva-abrir"]');
	if (reservationToggle && location.hash === '#reservar') reservationToggle.open = true;
	const reservationForm = $<HTMLFormElement>('[data-role="reserva-form"]');
	if (reservationForm) {
		const resError = $('[data-role="reserva-erro"]')!;
		const resStatus = $('[data-role="reserva-status"]')!;
		const resSubmit = $<HTMLButtonElement>('[data-role="reservar-enviar"]')!;

		reservationForm.addEventListener('submit', async (event) => {
			event.preventDefault();
			resError.hidden = true;
			resStatus.textContent = '';

			const fd = new FormData(reservationForm);
			const date = String(fd.get('date') ?? '').trim();
			const startTime = String(fd.get('startTime') ?? '').trim();
			const durationHours = Number(fd.get('durationHours'));
			const people = Number(fd.get('people'));
			const tableId = String(fd.get('tableId') ?? '').trim() || null;
			const boardgameId = String(fd.get('boardgameId') ?? '').trim() || null;
			const notes = String(fd.get('notes') ?? '').trim() || null;

			if (!date || !startTime) {
				resError.textContent = 'Escolha a data e o horário da reserva.';
				resError.hidden = false;
				resError.focus();
				return;
			}
			const [hh, mm] = startTime.split(':').map(Number);
			if (hh * 60 + mm + durationHours * 60 > 22 * 60) {
				resError.textContent = 'A reserva precisa terminar até as 22h, quando a loja fecha.';
				resError.hidden = false;
				resError.focus();
				return;
			}

			resSubmit.disabled = true;
			resSubmit.textContent = 'Enviando…';
			try {
				const response = checkSession(
					await post('/api/membros/reservas', { date, startTime, durationHours, people, tableId, boardgameId, notes }),
				);
				const data = await readJson<{ ok?: boolean; erro?: { mensagem?: string } }>(response);
				if (!response.ok) {
					resError.textContent = data?.erro?.mensagem ?? 'Não foi possível solicitar a reserva agora.';
					resError.hidden = false;
					resError.focus();
					return;
				}
				resStatus.textContent = 'Solicitação de reserva enviada! Atualizando sua lista…';
				window.setTimeout(() => location.reload(), 900);
			} catch {
				resError.textContent = 'Sem conexão com a internet. Verifique sua rede.';
				resError.hidden = false;
				resError.focus();
			} finally {
				resSubmit.disabled = false;
				resSubmit.textContent = 'Solicitar reserva';
			}
		});
	}

	root.querySelectorAll<HTMLButtonElement>('[data-role="cancelar-reserva"]').forEach((btn) => {
		btn.addEventListener('click', async () => {
			const id = btn.dataset.id;
			if (!id) return;
			const listStatus = $('[data-role="reserva-lista-status"]');
			btn.disabled = true;
			btn.textContent = 'Cancelando…';
			try {
				const response = checkSession(await post('/api/membros/reservas/cancelar', { id }));
				const data = await readJson<{ erro?: { mensagem?: string } }>(response);
				if (!response.ok) {
					if (listStatus) listStatus.textContent = data?.erro?.mensagem ?? 'Não foi possível cancelar a reserva.';
					btn.disabled = false;
					btn.textContent = 'Cancelar reserva';
					return;
				}
				if (listStatus) listStatus.textContent = 'Reserva cancelada.';
				window.setTimeout(() => location.reload(), 800);
			} catch {
				if (listStatus) listStatus.textContent = 'Sem conexão com a internet. Verifique sua rede.';
				btn.disabled = false;
				btn.textContent = 'Cancelar reserva';
			}
		});
	});

	// Plan change: a smaller plan from the next renewal, or undo a pending change (bigger plans go to the checkout)
	const changeStatus = $('[data-role="troca-status"]');
	root.querySelectorAll<HTMLButtonElement>('[data-role="trocar"]').forEach((btn) => {
		btn.addEventListener('click', async () => {
			const label = btn.textContent ?? '';
			btn.disabled = true;
			btn.textContent = 'Salvando…';
			try {
				const response = checkSession(await post('/api/membros/trocar', { nivel: Number(btn.dataset.nivel) }));
				const data = await readJson<{ erro?: { mensagem?: string } }>(response);
				if (!response.ok) {
					if (changeStatus) changeStatus.textContent = data?.erro?.mensagem ?? 'Não foi possível salvar a mudança. Tente novamente.';
					btn.disabled = false;
					btn.textContent = label;
					return;
				}
				if (changeStatus) changeStatus.textContent = 'Mudança salva.';
				window.setTimeout(() => location.reload(), 600);
			} catch {
				if (changeStatus) changeStatus.textContent = 'Sem conexão com a internet. Verifique sua rede.';
				btn.disabled = false;
				btn.textContent = label;
			}
		});
	});
}
