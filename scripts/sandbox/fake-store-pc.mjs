/**
 * Fake store PC for the local sandbox: sends a small catalog with the 3 plans, then keeps applying the site's
 * events through the signed /api/pdv-sync/* routes, like the real PDV. Paid orders arrive as PEDIDO_CRIADO plus
 * PAGAMENTO_APROVADO and are closed automatically.
 */
import { createHmac } from 'node:crypto';

const PIX_DISCOUNT_BP = 500;
const pixPrice = (cents) => Math.round(cents * (1 - PIX_DISCOUNT_BP / 10_000));

const products = [
	{ produtoId: 'p-shield', sku: 'SH-01', nome: 'Shield Dragon Shield Matte Preto (100)', categoria: 'Shields', grupo: 'Acessórios', precoCentavos: 6990, disponivel: 8 },
	{ produtoId: 'p-deckbox', sku: 'DB-01', nome: 'Deck Box Ultimate Guard Boulder', categoria: 'Deck boxes', grupo: 'Acessórios', precoCentavos: 5990, disponivel: 3 },
	{ produtoId: 'p-booster', sku: 'BO-01', nome: 'Booster Pokémon Escarlate e Violeta', categoria: 'Boosters', grupo: 'Lacrados', precoCentavos: 2990, disponivel: 24 },
];
const priceOf = Object.fromEntries(products.map((p) => [p.produtoId, p.precoCentavos]));
const plans = [
	{ nivel: 1, nome: 'JokenPlay', precoCentavos: 6000, inscricoes: 4, consumacaoCentavos: 1000, descontoBp: 0, weeklyBoardgameHours: 4, boardgameGuests: 1 },
	{ nivel: 2, nome: 'JokenPlus', precoCentavos: 12000, inscricoes: 8, consumacaoCentavos: 1500, descontoBp: 0, weeklyBoardgameHours: 6, boardgameGuests: 2 },
	{ nivel: 3, nome: 'JokenPro', precoCentavos: 18000, inscricoes: 12, consumacaoCentavos: 3000, descontoBp: 500, weeklyBoardgameHours: 8, boardgameGuests: 3 },
];

export function fakeStorePc({ siteUrl, token, log = console.log }) {
	const state = { seq: 0, cursor: 0, number: 100, orders: {}, subscriptions: {} };

	async function call(method, path, payload) {
		const body = payload === undefined ? '' : JSON.stringify(payload);
		const ts = String(Date.now());
		const signature = createHmac('sha256', token).update(`${ts}\n${method}\n${path}\n${body}`).digest('base64url');
		const response = await fetch(siteUrl + path, {
			method,
			body: method === 'GET' ? undefined : body,
			headers: { 'content-type': 'application/json', 'x-pdv-timestamp': ts, 'x-pdv-assinatura': signature, 'x-pdv-versao': '3' },
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text.slice(0, 200)}`);
		return JSON.parse(text);
	}

	async function sendStock() {
		const now = new Date().toISOString();
		await call('POST', '/api/pdv-sync/estoque', {
			pdvSeq: ++state.seq,
			completo: true,
			eventosAplicadosAte: state.cursor,
			geradoEm: now,
			pedidos: [],
			itens: products.map((p) => ({
				...p,
				noCatalogo: true,
				atualizadoEm: now,
				conteudo: { nomeSite: null, descricao: `${p.nome}. Produto de teste do sandbox.`, slug: p.produtoId.slice(2), destaque: false, fotos: [], ordemGrupo: null },
			})),
			loja: { acrescimoCartaoBp: 0, descontoPixBp: PIX_DISCOUNT_BP, planos: plans },
			// what is left in each paid member's cycle (the real PDV counts entries and credit used at the counter)
			saldosAssinaturas: Object.entries(state.subscriptions).map(([assinaturaId, sub]) => {
				const plan = plans[sub.nivel - 1];
				return {
					assinaturaId,
					cicloInicio: sub.inicio,
					cicloFim: sub.fim,
					inscricoesTotal: plan.inscricoes,
					inscricoesRestantes: Math.max(0, plan.inscricoes - 1),
					consumacaoTotalCentavos: plan.consumacaoCentavos,
					consumacaoRestanteCentavos: Math.max(0, plan.consumacaoCentavos - 350),
				};
			}),
		});
	}

	async function applyEvents() {
		const { eventos } = await call('GET', `/api/pdv-sync/eventos?depois=${state.cursor}&limite=50`);
		const results = [];
		for (const event of eventos) {
			if (event.tipo === 'PEDIDO_CRIADO') {
				const number = ++state.number;
				const pixTotal = event.payload.itens.reduce((sum, item) => sum + pixPrice(priceOf[item.produtoId] ?? item.precoUnitarioCentavos) * item.quantidade, 0);
				const fullTotal = event.payload.itens.reduce((sum, item) => sum + (priceOf[item.produtoId] ?? item.precoUnitarioCentavos) * item.quantidade, 0);
				state.orders[event.pedidoId] = { number, pixTotal, fullTotal };
				results.push({
					eventoId: event.id,
					status: 'APLICADO',
					pedido: { pedidoId: event.pedidoId, numeroPdv: number, status: 'PAGAMENTO_PENDENTE', validoAte: new Date(Date.now() + 48 * 3600e3).toISOString(), motivo: null, totalPixCentavos: pixTotal },
				});
				log(`order #${event.payload.numero} separated, Pix total ${pixTotal} cents`);
			} else if (event.tipo === 'PAGAMENTO_APROVADO') {
				const order = state.orders[event.pedidoId];
				// Pix pays the Pix total; card and Mercado Pago balance pay the full price
				const ok = order && event.payload.valorCentavos >= (event.payload.metodo === 'PIX' ? order.pixTotal : order.fullTotal);
				results.push(
					ok
						? { eventoId: event.id, status: 'APLICADO', pedido: { pedidoId: event.pedidoId, numeroPdv: order.number, status: 'PAGO', validoAte: null, motivo: null, totalPixCentavos: null } }
						: { eventoId: event.id, status: 'RECUSADO', motivo: 'VALOR_DIVERGENTE' },
				);
				log(`payment of ${event.payload.valorCentavos} cents (${event.payload.metodo}): ${ok ? 'sale closed' : 'refused'}`);
			} else if (event.tipo === 'ASSINATURA_PAGA') {
				const start = new Date();
				state.subscriptions[event.assinaturaId] = { nivel: event.payload.nivel, inicio: start.toISOString(), fim: new Date(start.getTime() + 30 * 86_400_000).toISOString() };
				results.push({ eventoId: event.id, status: 'APLICADO' });
				log(`subscription ${event.assinaturaId} paid (plan ${event.payload.nivel})`);
			} else {
				results.push({ eventoId: event.id, status: 'APLICADO' });
				log(`event ${event.tipo} applied`);
			}
			state.cursor = Math.max(state.cursor, event.id);
		}
		if (results.length) await call('POST', '/api/pdv-sync/eventos/ack', { resultados: results });
		// the balance of a member who just paid goes out right away (the real PDV sends it with every stock sync)
		if (Object.keys(state.subscriptions).length && results.length) await sendStock();
	}

	return { sendStock, applyEvents };
}
