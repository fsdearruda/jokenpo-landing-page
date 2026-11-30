/**
 * Fake store PC for the local sandbox: sends a small catalog with the 3 plans, then keeps applying the site's
 * events through the signed /api/pdv-sync/* routes, like the real PDV. Paid orders arrive as PEDIDO_CRIADO plus
 * PAGAMENTO_APROVADO and are closed automatically.
 */
import { createHash, createHmac } from 'node:crypto';

const PIX_DISCOUNT_BP = 500;
const pixPrice = (cents) => Math.round(cents * (1 - PIX_DISCOUNT_BP / 10_000));
const couponTotal = (cents, bp) => Math.max(1, cents - Math.round((cents * bp) / 10_000));
const hashCpf = (cpf) => createHash('sha256').update(String(cpf).replace(/\D/g, '')).digest('hex');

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

const sandboxBoardgames = [
	{ id: 'bg-catan', slug: 'catan', name: 'Catan', category: 'grandes', players: '3–4 jogadores', tag: 'Estratégia e negociação', publisher: 'Devir Brasil', imageUrl: 'catan.png', status: 'DISPONIVEL', visibleOnSite: true, sortOrder: 1 },
	{ id: 'bg-coup', slug: 'coup', name: 'Coup', category: 'medios', players: '2–6 jogadores', tag: 'Blefe e dedução', publisher: 'Grok Games', imageUrl: 'coup.png', status: 'EM_USO', visibleOnSite: true, sortOrder: 2 },
	{ id: 'bg-uno', slug: 'uno', name: "Uno: Show 'Em No Mercy", category: 'leves', players: '2–10 jogadores', tag: 'Partidas rápidas', publisher: 'Mattel', imageUrl: 'uno.jpg', status: 'RESERVADO', visibleOnSite: true, sortOrder: 3 },
	{ id: 'bg-zombicide', slug: 'zombicide', name: 'Zombicide', category: 'grandes', players: '1–6 jogadores', tag: 'Sobrevivência cooperativa', publisher: 'Galápagos / CMON', imageUrl: 'zombicide.jpg', status: 'MANUTENCAO', visibleOnSite: true, sortOrder: 4 },
];
const sandboxTables = [
	{ id: 'mesa-1', name: 'Mesa 1', capacity: 4, active: true },
	{ id: 'mesa-2', name: 'Mesa 2', capacity: 6, active: true },
	{ id: 'mesa-3', name: 'Mesa 3', capacity: 4, active: true },
];

export function fakeStorePc({ siteUrl, token, log = console.log }) {
	const state = {
		seq: 0,
		cursor: 0,
		number: 100,
		orders: {},
		subscriptions: {},
		customers: [
			{ customerId: 'cli-sem-email', cpfHash: hashCpf('11144477735'), firstName: 'Carlos', email: null, phoneLast4: '4321', hasPhone: true },
			{ customerId: 'cli-com-email', cpfHash: hashCpf('52998224725'), firstName: 'Bia', email: 'bia@exemplo.com', phoneLast4: '0002', hasPhone: true },
		],
		reservations: {},
	};

	async function call(method, path, payload) {
		const body = payload === undefined ? '' : JSON.stringify(payload);
		const ts = String(Date.now());
		const signature = createHmac('sha256', token).update(`${ts}\n${method}\n${path}\n${body}`).digest('base64url');
		const response = await fetch(siteUrl + path, {
			method,
			body: method === 'GET' ? undefined : body,
			headers: { 'content-type': 'application/json', 'x-pdv-timestamp': ts, 'x-pdv-assinatura': signature, 'x-pdv-versao': '6' },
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
			loja: { acrescimoCartaoBp: 0, descontoPixBp: PIX_DISCOUNT_BP, planos: plans, coupons: [{ code: 'JOKENPO10', discountBp: 1000 }] },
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
			boardgames: sandboxBoardgames,
			tables: sandboxTables,
			customers: state.customers,
			reservations: Object.values(state.reservations),
		});
	}

	async function applyEvents() {
		const { eventos } = await call('GET', `/api/pdv-sync/eventos?depois=${state.cursor}&limite=50`);
		const results = [];
		for (const event of eventos) {
			if (event.tipo === 'PEDIDO_CRIADO') {
				const number = ++state.number;
				const basePix = event.payload.itens.reduce((sum, item) => sum + pixPrice(priceOf[item.produtoId] ?? item.precoUnitarioCentavos) * item.quantidade, 0);
				const baseFull = event.payload.itens.reduce((sum, item) => sum + (priceOf[item.produtoId] ?? item.precoUnitarioCentavos) * item.quantidade, 0);
				const couponBp = event.payload.couponBp ?? null;
				const pixTotal = couponBp ? couponTotal(basePix, couponBp) : basePix;
				const fullTotal = couponBp ? couponTotal(baseFull, couponBp) : baseFull;
				state.orders[event.pedidoId] = { number, pixTotal, fullTotal, couponBp };
				results.push({
					eventoId: event.id,
					status: 'APLICADO',
					pedido: { pedidoId: event.pedidoId, numeroPdv: number, status: 'PAGAMENTO_PENDENTE', validoAte: new Date(Date.now() + 48 * 3600e3).toISOString(), motivo: null, totalPixCentavos: pixTotal },
				});
				log(`order #${event.payload.numero} separated, Pix total ${pixTotal} cents`);
			} else if (event.tipo === 'PAGAMENTO_APROVADO') {
				const order = state.orders[event.pedidoId];
				// Pix pays the Pix total; card and Mercado Pago balance pay the full price
				const expected = order ? (event.payload.metodo === 'PIX' ? order.pixTotal : order.fullTotal) : 0;
				const ok = Boolean(order) && (order.couponBp ? event.payload.valorCentavos === expected : event.payload.valorCentavos >= expected);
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
			} else if (event.tipo === 'CLIENTE_EMAIL_ADICIONADO') {
				const found = state.customers.find((c) => c.customerId === event.payload.customerId);
				if (found) found.email = event.payload.email;
				results.push({ eventoId: event.id, status: 'APLICADO' });
				log(`linked email ${event.payload.email} to ${event.payload.customerId}`);
			} else if (event.tipo === 'CLIENTE_CADASTRADO') {
				state.customers.push({
					customerId: `cli-${Date.now()}`,
					cpfHash: hashCpf(event.payload.cpf),
					firstName: event.payload.name.split(' ')[0],
					email: event.payload.email,
					phoneLast4: event.payload.phone.slice(-4),
					hasPhone: true,
				});
				results.push({ eventoId: event.id, status: 'APLICADO' });
				log(`registered customer ${event.payload.name}`);
			} else if (event.tipo === 'RESERVA_CRIADA') {
				const p = event.payload;
				const table = sandboxTables.find((t) => t.id === p.tableId) ?? null;
				const game = sandboxBoardgames.find((g) => g.id === p.boardgameId) ?? null;
				state.reservations[p.reservationId] = {
					reservationId: p.reservationId,
					customerEmail: p.customerEmail,
					tableId: p.tableId,
					tableName: table?.name ?? null,
					boardgameId: p.boardgameId,
					boardgameName: game?.name ?? null,
					status: 'CONFIRMADA',
					startsAt: p.startsAt,
					endsAt: p.endsAt,
					people: p.people,
					reason: null,
				};
				results.push({ eventoId: event.id, status: 'APLICADO' });
				log(`reservation ${p.reservationId} confirmed`);
			} else if (event.tipo === 'RESERVA_CANCELADA') {
				const r = state.reservations[event.payload.reservationId];
				if (r) {
					r.status = 'CANCELADA';
					r.reason = event.payload.reason;
				}
				results.push({ eventoId: event.id, status: 'APLICADO' });
				log(`reservation ${event.payload.reservationId} cancelled`);
			} else {
				results.push({ eventoId: event.id, status: 'APLICADO' });
				log(`event ${event.tipo} applied`);
			}
			state.cursor = Math.max(state.cursor, event.id);
		}
		if (results.length) {
			await call('POST', '/api/pdv-sync/eventos/ack', { resultados: results });
			await sendStock();
		}
	}

	return { sendStock, applyEvents };
}
