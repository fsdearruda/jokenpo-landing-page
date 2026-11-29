/** /membros/conta no navegador: gerar e acompanhar o Pix da mensalidade, copiar o código e cancelar. */
const raiz = document.querySelector<HTMLElement>('[data-conta]');
if (raiz) {
	const id = raiz.dataset.conta!;
	const t = raiz.dataset.t ?? '';
	const $ = <T extends Element = HTMLElement>(s: string) => raiz.querySelector<T>(s);
	const status = $('[data-role="status"]');
	let timer: number | undefined;
	/** Só reage a "pago" ou "venceu" de um Pix que esta página mostrou (o último Pix pode ser do mês passado). */
	let acompanhando = false;
	const hora = (iso: string | null) =>
		iso ? new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Fortaleza' }).format(new Date(iso)) : '';
	const brl = (c: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(c / 100);

	type Pix = { status: string; valorCentavos: number; qrCode: string | null; qrCodeBase64: string | null; expiraEm: string | null };
	const mostrar = (pix: Pix) => {
		const codigo = $('[data-role="codigo"]');
		if (!codigo || !status) return;
		if (pix.status === 'PENDENTE' && pix.qrCode) {
			acompanhando = true;
			codigo.hidden = false;
			const qr = $<HTMLImageElement>('[data-role="qr"]')!;
			qr.hidden = !pix.qrCodeBase64;
			if (pix.qrCodeBase64) qr.src = `data:image/png;base64,${pix.qrCodeBase64}`;
			$<HTMLInputElement>('[data-role="copia"]')!.value = pix.qrCode;
			status.textContent = `Aguardando o pagamento de ${brl(pix.valorCentavos)}. O código vale até ${hora(pix.expiraEm)}; esta página atualiza sozinha.`;
		} else if (!acompanhando) {
			return;
		} else if (pix.status === 'APROVADO') {
			codigo.hidden = true;
			status.textContent = 'Pagamento recebido! Seu mês já vale na loja.';
			window.setTimeout(() => location.reload(), 2500);
		} else if (pix.status === 'EXPIRADO') {
			codigo.hidden = true;
			status.textContent = 'O código venceu. Gere outro para pagar.';
		}
	};

	async function consultar() {
		window.clearTimeout(timer);
		try {
			const r = await fetch(`/api/membros/pix?id=${encodeURIComponent(id)}&t=${encodeURIComponent(t)}`, { headers: { accept: 'application/json' } });
			const dados = (await r.json()) as { pix?: Pix | null };
			if (dados.pix) mostrar(dados.pix);
			if (dados.pix?.status !== 'PENDENTE') return;
		} catch {
			/* sem rede: tenta de novo */
		}
		if (document.visibilityState === 'visible') timer = window.setTimeout(consultar, 5_000);
	}

	const gerar = $<HTMLButtonElement>('[data-role="gerar"]');
	gerar?.addEventListener('click', async () => {
		gerar.disabled = true;
		const rotulo = gerar.textContent;
		gerar.textContent = 'Gerando o Pix…';
		try {
			const r = await fetch('/api/membros/pix', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ id, t }),
			});
			const dados = (await r.json()) as Pix & { erro?: { mensagem?: string } };
			if (!r.ok) {
				if (status) status.textContent = dados.erro?.mensagem ?? 'Não deu pra gerar o Pix agora. Tenta de novo em instantes.';
				return;
			}
			mostrar(dados);
			$<HTMLInputElement>('[data-role="copia"]')?.focus();
			timer = window.setTimeout(consultar, 5_000);
		} catch {
			if (status) status.textContent = 'Sem conexão. Confere sua internet e tenta de novo.';
		} finally {
			gerar.disabled = false;
			gerar.textContent = rotulo;
		}
	});

	$('[data-role="copiar"]')?.addEventListener('click', async () => {
		const campo = $<HTMLInputElement>('[data-role="copia"]')!;
		try {
			await navigator.clipboard.writeText(campo.value);
			if (status) status.textContent = 'Código copiado. Cola no app do seu banco, na opção Pix copia e cola.';
		} catch {
			campo.select();
			if (status) status.textContent = 'Selecionei o código: copie e cole no app do banco.';
		}
	});

	const cancelar = $<HTMLButtonElement>('[data-role="cancelar"]');
	cancelar?.addEventListener('click', async () => {
		const aviso = $('[data-role="cancelar-status"]')!;
		cancelar.disabled = true;
		cancelar.textContent = 'Cancelando…';
		try {
			const r = await fetch('/api/membros/cancelar', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ id, t }),
			});
			const dados = (await r.json()) as { erro?: { mensagem?: string } };
			if (!r.ok) {
				aviso.textContent = dados.erro?.mensagem ?? 'Não deu pra cancelar agora. Tenta de novo em instantes.';
				return;
			}
			aviso.textContent = 'Assinatura cancelada. Mandamos a confirmação por e-mail.';
			window.setTimeout(() => location.reload(), 2000);
		} catch {
			aviso.textContent = 'Sem conexão. Confere sua internet e tenta de novo.';
		} finally {
			cancelar.disabled = false;
			cancelar.textContent = 'Sim, cancelar';
		}
	});

	// Voltou com um Pix aberto (ou recarregou a página): mostra o código de novo
	if (gerar) void consultar();
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible' && gerar) void consultar();
	});
}
