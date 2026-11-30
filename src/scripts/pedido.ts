/**
 * /loja/pedido?id=… in the browser: shows the order status, keeps checking while it waits for a payment (Pix open,
 * card in review, Mercado Pago balance on its way back) and shows the Pix code again if the customer returns.
 */
import { formatPrice } from '../lib/catalog';
import { gravarSacola, lerPedido } from './sacola';

type Payment = { status: string; metodo: string; valorCentavos: number; qrCode: string | null; qrCodeBase64: string | null; expiraEm: string | null };
type Order = {
	id: string;
	numero: number;
	status: string;
	motivo: string | null;
	itens: { descricao: string; quantidade: number; totalCentavos: number }[];
	totalCentavos: number;
	couponBp?: number | null;
	totalPixCentavos?: number | null;
	pagarAte?: string | null;
	pagamento: Payment | null;
};

const root = document.querySelector<HTMLElement>('[data-pedido]');
if (root) {
	const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
	const id = new URLSearchParams(location.search).get('id') ?? '';
	const helpBox = $('[data-role="carregando-ajuda"]');
	const retryBtn = $<HTMLButtonElement>('[data-role="tentar-novamente"]');
	let timer: number | undefined;
	let slowTimer: number | undefined;
	let activeController: AbortController | null = null;
	let firstPaint = true;

	const clearSlowHelp = () => {
		window.clearTimeout(slowTimer);
		helpBox.hidden = true;
	};

	const scheduleSlowHelp = () => {
		window.clearTimeout(slowTimer);
		helpBox.hidden = true;
		slowTimer = window.setTimeout(() => {
			if (!$('[data-role="carregando"]').hidden) helpBox.hidden = false;
		}, 8_000);
	};

	const action = (label: string, href: string, kind: 'primary' | 'secondary' = 'primary') => {
		const a = document.createElement('a');
		a.className = `button ${kind === 'primary' ? 'button-yellow' : 'button-pink'}`;
		a.href = href;
		a.textContent = label;
		return a;
	};
	const whatsappLink = (o: Order) =>
		`https://wa.me/${root.dataset.whatsapp}?text=${encodeURIComponent(`Oi, Jokenpo! Sobre o pedido #${o.numero} do site.`)}`;

	/** Title, text and actions for each situation. */
	function describe(o: Order): { title: string; text: string; actions: HTMLElement[]; waiting: boolean } {
		const p = o.pagamento;
		const paid = { title: 'Pedido confirmado!', text: 'Retire na loja informando o número do pedido. Segunda a sábado, das 14h às 22h.', actions: [] };
		if (o.status === 'PAGO') return { ...paid, waiting: false };
		if (o.status === 'ENTREGUE') return { title: 'Pedido entregue!', text: 'Obrigado por comprar na Jokenpo.', actions: [action('Ver produtos', '/loja')], waiting: false };
		if (o.status === 'AGUARDANDO_PAGAMENTO') {
			if (p?.status === 'APROVADO') return { ...paid, waiting: true };
			if (p?.status === 'PENDENTE' && p.metodo === 'PIX') return { title: 'Aguardando Pix', text: `Pague ${formatPrice(p.valorCentavos)} pelo código gerado. Esta página atualiza sozinha após a confirmação.`, actions: [], waiting: true };
			if (p?.status === 'PENDENTE') return { title: 'Pagamento em análise', text: 'Seu pagamento está em análise. Esta página atualiza sozinha assim que for confirmado.', actions: [], waiting: true };
			return {
				title: 'Aguardando confirmação',
				text: 'A confirmação pelo saldo Mercado Pago pode levar alguns instantes.',
				actions: [action('Voltar para pagar', '/loja/finalizar')],
				waiting: true,
			};
		}
		const refunded = o.motivo?.startsWith('Pagamento devolvido');
		if (o.status === 'RECUSADO' || o.status === 'CANCELADO') {
			return {
				title: 'Pedido não concluído',
				text: refunded ? `${o.motivo}. O valor será devolvido pelo Mercado Pago.` : (o.motivo ?? 'O pedido foi cancelado.'),
				actions: [action('Falar no WhatsApp', whatsappLink(o), 'secondary')],
				waiting: false,
			};
		}
		if (o.status === 'EXPIRADO') return { title: 'Tempo de pagamento expirado', text: 'Os itens voltaram para a loja. Se quiser, faça um novo pedido.', actions: [action('Ver produtos', '/loja')], waiting: false };
		// orders of the older flow (store confirms first)
		return { title: 'Pedido pendente', text: 'Fale com a loja para combinar o pagamento.', actions: [action('Falar no WhatsApp', whatsappLink(o), 'secondary')], waiting: false };
	}

	function paint(o: Order) {
		clearSlowHelp();
		$('[data-role="carregando"]').hidden = true;
		$('[data-role="erro"]').hidden = true;
		$('[data-role="conteudo"]').hidden = false;
		const view = describe(o);
		$('[data-role="numero"]').textContent = `Pedido #${o.numero}`;
		$('[data-role="titulo"]').textContent = view.title;
		$('[data-role="texto"]').textContent = view.text;
		$('[data-role="acoes"]').replaceChildren(...view.actions);
		$('[data-role="itens"]').replaceChildren(
			...o.itens.map((i) => Object.assign(document.createElement('li'), { textContent: `${i.quantidade}× ${i.descricao} · ${formatPrice(i.totalCentavos)}` })),
		);
		const paid = o.pagamento?.status === 'APROVADO' || o.pagamento?.status === 'ESTORNAR' || o.pagamento?.status === 'ESTORNADO' ? o.pagamento.valorCentavos : null;
		const couponNote = o.couponBp ? ` (cupom -${(o.couponBp / 100).toLocaleString('pt-BR')}%)` : '';
		$('[data-role="total"]').textContent = paid !== null ? `Total pago${couponNote}: ${formatPrice(paid)}` : `Total${couponNote}: ${formatPrice(o.totalCentavos)}`;
		const pix = o.status === 'AGUARDANDO_PAGAMENTO' && o.pagamento?.status === 'PENDENTE' && o.pagamento.metodo === 'PIX' && o.pagamento.qrCode ? o.pagamento : null;
		$('[data-role="pix"]').hidden = !pix;
		if (pix) {
			const img = $<HTMLImageElement>('[data-role="pix-qr"]');
			img.hidden = !pix.qrCodeBase64;
			if (pix.qrCodeBase64) img.src = `data:image/png;base64,${pix.qrCodeBase64}`;
			$<HTMLTextAreaElement>('[data-role="pix-codigo"]').value = pix.qrCode ?? '';
		}
		// paid: the bag of this browser was for this order
		if ((o.status === 'PAGO' || o.pagamento?.status === 'APROVADO') && lerPedido()?.id === o.id) gravarSacola([]);
		if (firstPaint) {
			firstPaint = false;
			$('#pedido-titulo').focus({ preventScroll: true });
		}
		window.clearTimeout(timer);
		if (view.waiting) timer = window.setTimeout(load, document.visibilityState === 'visible' ? 4_000 : 15_000);
	}

	function fail(title: string, text: string) {
		clearSlowHelp();
		$('[data-role="carregando"]').hidden = true;
		$('[data-role="conteudo"]').hidden = true;
		const errorBox = $('[data-role="erro"]');
		errorBox.hidden = false;
		$('[data-role="erro-titulo"]').textContent = title;
		$('[data-role="erro-texto"]').textContent = text;
		errorBox.focus({ preventScroll: true });
	}

	async function load(fromRetry = false) {
		if (firstPaint && (fromRetry || !slowTimer)) scheduleSlowHelp();
		activeController?.abort();
		const controller = new AbortController();
		activeController = controller;
		try {
			const response = await fetch(`/api/pdv/pedidos/${encodeURIComponent(id)}`, {
				headers: { accept: 'application/json' },
				signal: controller.signal,
			});
			if (response.status === 404) return fail('Pedido não encontrado', 'Confira o link recebido ou fale com a loja.');
			if (!response.ok) throw new Error(String(response.status));
			paint((await response.json()) as Order);
		} catch (error) {
			if (error instanceof DOMException && error.name === 'AbortError') return;
			if (firstPaint) fail('Não foi possível carregar o pedido', 'Atualize a página ou tente novamente em instantes.');
			else timer = window.setTimeout(load, 10_000);
		}
	}

	retryBtn.addEventListener('click', () => {
		void load(true);
	});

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
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') void load();
	});

	if (/^[0-9a-f-]{36}$/i.test(id)) void load();
	else fail('Pedido não encontrado', 'Confira o link recebido ou fale com a loja.');
}
