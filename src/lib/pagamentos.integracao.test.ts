import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from './db';
import { assinar, activateCardRenewal, cancelarAssinatura, trocarPlano, verificarCadastro, faxinaDasAssinaturas, membroDaSessao, membrosDaSessao, pedidosDaSessao, pixDaMensalidade } from './assinaturas';
import { membershipCoupon } from './coupons';
import { carteiraDoPedido, conciliarPixVencidos, estornarPendentes, lerDadosPagamento, pagarPedido, processarCobrancaMp, reconcilePendingMembershipCard } from './pagamentos';
import { hashCpf } from './pdv/sync';
import { abrirSessao, consumirLink, encerrarSessao, pedirLinkDeLogin, sessaoDoCookie } from './sessao-membro';
import { cloudPdv, confirmarEventos, estadoDaSincronizacao, listarEventos, receberEstoque } from './pdv/cloud';
import type { EnvioEstoque, PlanoFoto } from './pdv/sync';
import { POST as webhook } from '../pages/api/mercadopago/webhook';

process.env.MP_ACCESS_TOKEN = 'APP_USR-0000000000000000-teste';
process.env.RESEND_API_KEY = 're_teste';
process.env.RESEND_EMAIL_DOMAIN = 'jokenpo.cards';

const planos: PlanoFoto[] = [1, 2, 3].map((nivel) => ({
	nivel, nome: `Assinatura ${nivel}`, precoCentavos: 6000 * nivel, inscricoes: 4 * nivel, consumacaoCentavos: 1000 * nivel, descontoBp: nivel === 3 ? 500 : 0,
}));

// ─── Mercado Pago e Resend de mentira ───────────────────
type Order = { id: string; status: string; status_detail: string; external_reference: string; total_amount: string; total_paid_amount?: string; transactions: unknown };
const orders = new Map<string, Order>();
const emails: { to: string[]; subject: string; text: string }[] = [];
const chamadas: string[] = [];
let assinaturaMp: Record<string, unknown> = {};
/** Card subscriptions created before the latest one (`assinaturaMp`), by id: PRE1, PRE2… */
const preapprovalsAntigas = new Map<string, Record<string, unknown>>();
let nPre = 0;
let cobrancaMp: Record<string, unknown> = {};
const preapprovalBodies: Record<string, unknown>[] = [];
const preapprovalPuts: Record<string, unknown>[] = [];
let pagamentoMp: Record<string, unknown> = {};
let nOrder = 0;
const preferencias: Record<string, unknown>[] = [];

const fetchFalso = vi.fn(async (entrada: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(entrada));
	const metodo = init?.method ?? 'GET';
	const corpo = init?.body ? JSON.parse(String(init.body)) : undefined;
	chamadas.push(`${metodo} ${url.pathname}`);
	const resposta = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
	if (url.host === 'api.resend.com') {
		emails.push(corpo);
		return resposta({ id: 'email' });
	}
	if (metodo === 'POST' && url.pathname === '/v1/orders') {
		const id = `ORD${++nOrder}`;
		const pm = corpo.transactions.payments[0].payment_method;
		if (pm.type !== 'bank_transfer') {
			// card: tok-ok approves, tok-analise stays in review, tok-recusa is refused, tok-invalido is a 400
			if (pm.token === 'tok-invalido') return resposta({ errors: [{ code: 'invalid_card_token' }] }, 400);
			const [status, detalhe] = pm.token === 'tok-ok' ? ['processed', 'accredited'] : pm.token === 'tok-analise' ? ['processing', 'in_review'] : ['failed', 'insufficient_amount'];
			const o: Order = {
				id, status, status_detail: detalhe, external_reference: corpo.external_reference, total_amount: corpo.total_amount,
				...(status === 'processed' ? { total_paid_amount: corpo.total_amount } : {}),
				transactions: { payments: [{ id: `PAY${nOrder}`, status, payment_method: pm }] },
			};
			orders.set(id, o);
			return resposta(o, 201);
		}
		const o: Order = {
			id, status: 'action_required', status_detail: 'waiting_transfer', external_reference: corpo.external_reference, total_amount: corpo.total_amount,
			transactions: { payments: [{ id: `PAY${nOrder}`, status: 'action_required', payment_method: { id: 'pix', type: 'bank_transfer', qr_code: `pix-${id}`, qr_code_base64: 'iVBOR', ticket_url: 'https://mp/t' } }] },
		};
		orders.set(id, o);
		return resposta(o, 201);
	}
	const order = /^\/v1\/orders\/([^/]+)(\/refund|\/cancel)?$/.exec(url.pathname);
	if (order) {
		const o = orders.get(order[1]);
		if (!o) return resposta({ message: 'not found' }, 404);
		if (order[2] === '/refund') {
			if (o.status === 'refunded') return resposta({ errors: [{ code: 'order_already_refunded' }] }, 409);
			o.status = 'refunded';
			return resposta(o, 201);
		}
		if (order[2] === '/cancel') {
			if (o.status !== 'action_required') return resposta({ errors: [{ code: 'cannot_cancel_order' }] }, 409);
			o.status = 'canceled';
			return resposta(o);
		}
		return resposta(o);
	}
	if (metodo === 'POST' && url.pathname === '/preapproval') {
		preapprovalBodies.push(corpo);
		// card token from the checkout page: tok-ok is authorized right away, anything else is refused (4xx)
		if (corpo.card_token_id && corpo.card_token_id !== 'tok-ok') return resposta({ message: 'Card token rejected', status: 400 }, 400);
		if (assinaturaMp.id) preapprovalsAntigas.set(String(assinaturaMp.id), assinaturaMp);
		const id = `PRE${++nPre}`;
		assinaturaMp = corpo.card_token_id
			? { id, status: 'authorized', external_reference: corpo.external_reference, auto_recurring: corpo.auto_recurring }
			: { id, status: 'pending', external_reference: corpo.external_reference, auto_recurring: corpo.auto_recurring, init_point: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=${id}` };
		return resposta(assinaturaMp, 201);
	}
	const pre = /^\/preapproval\/(PRE\d+)$/.exec(url.pathname);
	if (pre) {
		const atual = pre[1] === assinaturaMp.id;
		let a = atual ? assinaturaMp : preapprovalsAntigas.get(pre[1]);
		if (!a) return resposta({ message: 'not found' }, 404);
		if (metodo === 'PUT') {
			preapprovalPuts.push({ id: pre[1], ...corpo });
			a = { ...a, ...(corpo.status ? { status: corpo.status } : {}), ...(corpo.auto_recurring ? { auto_recurring: { ...(a.auto_recurring as object), ...corpo.auto_recurring } } : {}) };
			if (atual) assinaturaMp = a;
			else preapprovalsAntigas.set(pre[1], a);
		}
		return resposta(a);
	}
	if (metodo === 'POST' && url.pathname === '/checkout/preferences') {
		preferencias.push(corpo);
		return resposta({ id: `PREF${preferencias.length}`, init_point: 'https://mp/checkout' }, 201);
	}
	if (metodo === 'POST' && /^\/v1\/payments\/[^/]+\/refunds$/.test(url.pathname)) return resposta({ id: 1, status: 'approved' }, 201);
	if (url.pathname.startsWith('/authorized_payments/')) return resposta(cobrancaMp);
	if (url.pathname.startsWith('/v1/payments/')) return resposta(pagamentoMp);
	return resposta({ message: `rota de teste não existe: ${metodo} ${url.pathname}` }, 404);
});
vi.stubGlobal('fetch', fetchFalso);

const pagarOrder = (id: string) => {
	const o = orders.get(id)!;
	Object.assign(o, { status: 'processed', status_detail: 'accredited', total_paid_amount: o.total_amount });
};
const avisoOrder = (id: string) =>
	webhook({ request: new Request('http://localhost/api/mercadopago/webhook', { method: 'POST', body: JSON.stringify({ type: 'order', action: 'order.processed', data: { id } }) }), url: new URL('http://localhost/api/mercadopago/webhook') } as never);

let seq = 0;
const envio = (extra: Partial<EnvioEstoque> = {}): EnvioEstoque => ({
	pdvSeq: ++seq, completo: true, eventosAplicadosAte: 0, geradoEm: new Date().toISOString(), pedidos: [],
	itens: [{ produtoId: 'p1', sku: null, nome: 'Shield', categoria: null, grupo: null, precoCentavos: 2500, disponivel: 5, noCatalogo: true, atualizadoEm: new Date().toISOString() }],
	loja: { acrescimoCartaoBp: 0, descontoPixBp: 500, planos },
	...extra,
});

beforeEach(async () => {
	const db = sql();
	await db`TRUNCATE pdv_produto, pdv_pedido, pdv_evento, pdv_limite_ip, mp_pagamento, membro_login, membro_sessao, membro, pdv_boardgame, pdv_table, pdv_customer, site_reservation, site_coupon_redemption RESTART IDENTITY`;
	await db`UPDATE pdv_sync SET pdv_seq = 0, eventos_aplicados_ate = 0, ultimo_contato_em = NULL, ultimo_estoque_em = NULL, alerta_chave = '', planos = NULL, site_coupons = '[]'::jsonb`;
	seq = 0;
	orders.clear();
	nOrder = 0;
	preferencias.length = 0;
	emails.length = 0;
	chamadas.length = 0;
	preapprovalBodies.length = 0;
	preapprovalPuts.length = 0;
	preapprovalsAntigas.clear();
	assinaturaMp = {};
	nPre = 0;
	delete process.env.MP_WEBHOOK_SECRET;
	await receberEstoque(envio(), 3);
});

afterAll(async () => {
	vi.unstubAllGlobals();
	await sql().end();
});

const avisoPagamento = (id: string) =>
	webhook({ request: new Request('http://localhost/api/mercadopago/webhook', { method: 'POST', body: JSON.stringify({ type: 'payment', action: 'payment.updated', data: { id } }) }), url: new URL('http://localhost/api/mercadopago/webhook') } as never);

/** Checkout order (waiting for payment): Shield R$ 25,00, R$ 23,75 no Pix. */
const novoPedido = (telefone = '84999990000') =>
	cloudPdv.criarPedido({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Souza', telefoneContato: telefone, emailContato: 'Ana@Exemplo.com' });
const cartao = (token: string, parcelas = 3) =>
	({ meio: 'credit_card', token, metodoId: 'master', parcelas, identificacao: { type: 'CPF', number: '52998224725' } }) as const;
const eventosDoPdv = async () => (await listarEventos(0, 50, 3)).map((e) => ({ tipo: e.tipo, pedidoId: e.pedidoId, payload: e.payload }));

describe('checkout', () => {
	it('cria o pedido esperando pagamento: segura o estoque e não manda nada para o PDV', async () => {
		const p = await novoPedido();
		expect(p).toMatchObject({ status: 'AGUARDANDO_PAGAMENTO', totalCentavos: 2500, totalPixCentavos: 2375 });
		expect(Date.parse(p.pagarAte!) - Date.now()).toBeGreaterThan(30 * 60_000);
		expect((await cloudPdv.listarEstoque())[0].disponivel).toBe(4);
		expect(await eventosDoPdv()).toEqual([]);
		await expect(cloudPdv.criarPedido({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana', telefoneContato: '84999990001', emailContato: 'x' })).rejects.toThrow(/e-mail/);
		await receberEstoque(envio(), 2); // PC antigo não entende pagamento no cartão
		await expect(novoPedido('84999990002')).rejects.toMatchObject({ code: 'LOJA_OFFLINE' });
	});

	it('Pix: gera uma vez, aprova pelo aviso e só então manda o pedido e o pagamento para o PDV', async () => {
		const p = await novoPedido();
		const r = await pagarPedido(p.id, { meio: 'pix' });
		expect(r).toMatchObject({ status: 'PENDENTE', pagamento: { metodo: 'PIX', valorCentavos: 2375, qrCode: 'pix-ORD1' } });
		expect(orders.get('ORD1')).toMatchObject({ total_amount: '23.75', external_reference: `ped-${p.id}` });
		await pagarPedido(p.id, { meio: 'pix' });
		expect(chamadas.filter((c) => c === 'POST /v1/orders')).toHaveLength(1);

		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'PENDENTE' });
		expect(await eventosDoPdv()).toEqual([]);
		pagarOrder('ORD1');
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'APROVADO' });
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'APROVADO' }); // repetido

		expect((await cloudPdv.buscarPedido(p.id)).status).toBe('PAGO');
		expect(await eventosDoPdv()).toEqual([
			{ tipo: 'PEDIDO_CRIADO', pedidoId: p.id, payload: expect.objectContaining({ numero: p.numero, nomeContato: 'Ana Souza', descontoPixBp: 500 }) },
			{ tipo: 'PAGAMENTO_APROVADO', pedidoId: p.id, payload: expect.objectContaining({ pagamentoId: 'PAY1', valorCentavos: 2375, metodo: 'PIX' }) },
		]);
		// a foto do PDV que já inclui o pedido não desconta duas vezes
		await receberEstoque(envio({ eventosAplicadosAte: 2, itens: [{ ...envio().itens[0], disponivel: 4 }] }), 3);
		expect((await cloudPdv.listarEstoque())[0].disponivel).toBe(4);
	});

	it('cartão aprovado na hora: preço cheio, com parcelas', async () => {
		const p = await novoPedido();
		expect(await pagarPedido(p.id, cartao('tok-ok'))).toMatchObject({ status: 'APROVADO', pagamento: { metodo: 'CREDITO', status: 'APROVADO', valorCentavos: 2500 } });
		expect(orders.get('ORD1')).toMatchObject({ total_amount: '25.00' });
		const [linha] = await sql()`SELECT parcelas FROM mp_pagamento`;
		expect(linha.parcelas).toBe(3);
		expect((await eventosDoPdv()).map((e) => [e.tipo, e.payload.metodo ?? null, e.payload.valorCentavos ?? null])).toEqual([
			['PEDIDO_CRIADO', null, null],
			['PAGAMENTO_APROVADO', 'CREDITO', 2500],
		]);
		await expect(pagarPedido(p.id, cartao('tok-ok'))).rejects.toThrow(/já foi pago/);
	});

	it('cartão recusado ou inválido: nada é gravado nem enviado, e dá para tentar de novo', async () => {
		const p = await novoPedido();
		expect(await pagarPedido(p.id, cartao('tok-recusa'))).toMatchObject({ status: 'RECUSADO', mensagem: expect.stringMatching(/limite/) });
		expect(await pagarPedido(p.id, cartao('tok-invalido'))).toMatchObject({ status: 'RECUSADO' });
		expect(await sql()`SELECT id FROM mp_pagamento`).toHaveLength(0);
		expect(await eventosDoPdv()).toEqual([]);
		expect(await pagarPedido(p.id, { meio: 'debit_card', token: 'tok-ok', metodoId: 'debmaster', parcelas: 1 })).toMatchObject({ status: 'APROVADO', pagamento: { metodo: 'DEBITO' } });
	});

	it('cartão em análise fica pendente (sem cobrar de novo) até o aviso', async () => {
		const p = await novoPedido();
		expect(await pagarPedido(p.id, cartao('tok-analise'))).toMatchObject({ status: 'PENDENTE' });
		expect(await pagarPedido(p.id, cartao('tok-ok'))).toMatchObject({ status: 'PENDENTE' });
		expect(chamadas.filter((c) => c === 'POST /v1/orders')).toHaveLength(1);
		pagarOrder('ORD1');
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'APROVADO' });
		expect((await cloudPdv.buscarPedido(p.id)).status).toBe('PAGO');
	});

	it('trocar do Pix para o cartão cancela o Pix aberto; se o Pix já tinha sido pago, vale ele', async () => {
		const p = await novoPedido();
		await pagarPedido(p.id, { meio: 'pix' });
		expect(await pagarPedido(p.id, cartao('tok-ok'))).toMatchObject({ status: 'APROVADO', pagamento: { metodo: 'CREDITO' } });
		expect(orders.get('ORD1')?.status).toBe('canceled');

		const q = await novoPedido('84999990003');
		await pagarPedido(q.id, { meio: 'pix' });
		pagarOrder('ORD3');
		expect(await pagarPedido(q.id, cartao('tok-ok'))).toMatchObject({ status: 'APROVADO', pagamento: { metodo: 'PIX' } });
		expect(chamadas.filter((c) => c === 'POST /v1/orders')).toHaveLength(3); // nenhum cartão para o segundo pedido
	});

	it('acabou no balcão: a loja recusa, o pagamento é devolvido e o cliente vê o motivo', async () => {
		const p = await novoPedido();
		await pagarPedido(p.id, cartao('tok-ok'));
		const [criado, pago] = await listarEventos(0, 50, 3);
		const { estornar } = await confirmarEventos([
			{ eventoId: criado.id, status: 'RECUSADO', motivo: 'ESTOQUE_INSUFICIENTE', pedido: { pedidoId: p.id, numeroPdv: 31, status: 'RECUSADO', validoAte: null, motivo: 'Sem estoque: Shield' } },
			{ eventoId: pago.id, status: 'RECUSADO', motivo: 'PEDIDO_ENCERRADO', pedido: { pedidoId: p.id, numeroPdv: 31, status: 'RECUSADO', validoAte: null, motivo: 'Sem estoque: Shield' } },
		], 3);
		expect(estornar).toBe(1);
		expect(await estornarPendentes()).toEqual({ estornados: 1, falhas: 0 });
		expect(chamadas).toContain('POST /v1/orders/ORD1/refund');
		expect(await cloudPdv.buscarPedido(p.id)).toMatchObject({ status: 'RECUSADO', motivo: 'Pagamento devolvido: Sem estoque: Shield' });
	});

	it('sem pagamento a tempo expira e solta o estoque; Pix pago em cima da hora ainda vai para a loja', async () => {
		const p = await novoPedido();
		await pagarPedido(p.id, { meio: 'pix' });
		await sql()`UPDATE pdv_pedido SET criado_em = now() - interval '40 minutes'`;
		expect(await cloudPdv.buscarPedido(p.id)).toMatchObject({ status: 'EXPIRADO', motivo: 'Pagamento não concluído a tempo' });
		expect((await cloudPdv.listarEstoque())[0].disponivel).toBe(5);
		await expect(pagarPedido(p.id, cartao('tok-ok'))).rejects.toThrow(/tempo para pagar/);
		pagarOrder('ORD1');
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'APROVADO' });
		expect((await eventosDoPdv()).map((e) => e.tipo)).toEqual(['PEDIDO_CRIADO', 'PAGAMENTO_APROVADO']);
	});

	it('saldo do Mercado Pago: preferência com preço cheio e aviso de pagamento (uma vez só)', async () => {
		const p = await novoPedido();
		expect(await carteiraDoPedido(p.id)).toEqual({ preferenciaId: 'PREF1' });
		expect(preferencias[0]).toMatchObject({ external_reference: `ped-${p.id}`, metadata: { canal: 'carteira' }, items: [{ unit_price: 25 }] });
		pagamentoMp = { id: 555, status: 'approved', transaction_amount: 25, date_approved: new Date().toISOString(), external_reference: `ped-${p.id}`, payment_type_id: 'account_money', metadata: { canal: 'carteira' } };
		expect(await (await avisoPagamento('555')).json()).toMatchObject({ resultado: 'APROVADO' });
		expect(await (await avisoPagamento('555')).json()).toMatchObject({ resultado: 'REPETIDO' });
		expect((await eventosDoPdv())[1]).toMatchObject({ tipo: 'PAGAMENTO_APROVADO', payload: { pagamentoId: '555', metodo: 'DEBITO', valorCentavos: 2500 } });
		// pagamento que não veio do checkout (ex.: maquininha) não é pedido
		pagamentoMp = { ...pagamentoMp, id: 556, metadata: {} };
		expect(await (await avisoPagamento('556')).json()).toMatchObject({ resultado: 'IGNORADO' });
		// pago duas vezes: o segundo é devolvido pela API de pagamentos
		pagamentoMp = { ...pagamentoMp, id: 557, metadata: { canal: 'carteira' } };
		expect(await (await avisoPagamento('557')).json()).toMatchObject({ resultado: 'ESTORNAR' });
		expect(chamadas).toContain('POST /v1/payments/557/refunds'); // the webhook refunds right away
		const linhas = await sql()`SELECT mp_pagamento_id, status FROM mp_pagamento ORDER BY criado_em`;
		expect(linhas.map((l) => [l.mp_pagamento_id, l.status])).toEqual([['555', 'APROVADO'], ['557', 'ESTORNADO']]);
	});

	it('lê o que o Payment Brick manda e recusa o resto', () => {
		expect(lerDadosPagamento({ selectedPaymentMethod: 'bank_transfer', formData: { payment_method_id: 'pix' } })).toEqual({ meio: 'pix' });
		const card = { token: 'ff8080814c11e237014c1ff593b57b4d', payment_method_id: 'master', installments: 6, payer: { identification: { type: 'CPF', number: '529.982.247-25' } } };
		expect(lerDadosPagamento({ selectedPaymentMethod: 'credit_card', formData: card })).toEqual({
			meio: 'credit_card', token: card.token, metodoId: 'master', parcelas: 6, identificacao: { type: 'CPF', number: '52998224725' },
		});
		expect(lerDadosPagamento({ selectedPaymentMethod: 'debit_card', formData: { ...card, installments: 6 } })).toMatchObject({ parcelas: 1 });
		expect(lerDadosPagamento({ selectedPaymentMethod: 'credit_card', formData: { ...card, installments: 13 } })).toBeNull();
		expect(lerDadosPagamento({ selectedPaymentMethod: 'credit_card', formData: { ...card, token: 'x y' } })).toBeNull();
		expect(lerDadosPagamento({ selectedPaymentMethod: 'ticket', formData: { payment_method_id: 'bolbradesco' } })).toBeNull();
		expect(lerDadosPagamento(null)).toBeNull();
	});

	it('aviso de order que não é do site (maquininha do PDV) é ignorado', async () => {
		orders.set('ORDPOINT', { id: 'ORDPOINT', status: 'processed', status_detail: 'accredited', external_reference: 'cobranca-pdv', total_amount: '10.00', transactions: {} });
		expect(await (await avisoOrder('ORDPOINT')).json()).toMatchObject({ resultado: 'IGNORADO' });
	});

	it('Pix pago sem aviso (cliente fechou a página) é conciliado depois de vencer', async () => {
		const p = await novoPedido();
		await pagarPedido(p.id, { meio: 'pix' });
		pagarOrder('ORD1');
		await sql()`UPDATE mp_pagamento SET expira_em = now() - interval '10 minutes'`;
		expect(await conciliarPixVencidos()).toEqual({ conferidos: 1, aprovados: 1 });
		expect((await cloudPdv.buscarPedido(p.id)).status).toBe('PAGO');
		expect(await conciliarPixVencidos()).toEqual({ conferidos: 0, aprovados: 0 });
	});

	it('Pix vencendo é cancelado no Mercado Pago antes de gerar outro', async () => {
		const p = await novoPedido();
		await pagarPedido(p.id, { meio: 'pix' });
		await sql()`UPDATE mp_pagamento SET expira_em = now() + interval '1 minute'`;
		expect(await pagarPedido(p.id, { meio: 'pix' })).toMatchObject({ pagamento: { qrCode: 'pix-ORD2' } });
		expect(orders.get('ORD1')?.status).toBe('canceled');
	});

	it('devolução feita antes mas não gravada (409 do Mercado Pago) conta como devolvida', async () => {
		const p = await novoPedido();
		await pagarPedido(p.id, { meio: 'pix' });
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		orders.get('ORD1')!.status = 'refunded';
		await sql()`UPDATE mp_pagamento SET status = 'ESTORNAR'`;
		expect(await estornarPendentes()).toEqual({ estornados: 1, falhas: 0 });
	});

	it('com a assinatura secreta configurada, aviso sem assinatura válida é recusado', async () => {
		process.env.MP_WEBHOOK_SECRET = 'segredo';
		expect((await avisoOrder('ORD1')).status).toBe(401);
		const ts = '1704908010';
		const v1 = createHmac('sha256', 'segredo').update(`id:ord9;request-id:r1;ts:${ts};`).digest('hex');
		const r = await webhook({
			request: new Request('http://localhost/api/mercadopago/webhook', { method: 'POST', headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': 'r1' }, body: JSON.stringify({ type: 'order', data: { id: 'ORD9' } }) }),
			url: new URL('http://localhost/api/mercadopago/webhook'),
		} as never);
		expect(r.status).not.toBe(401);
	});
});

describe('assinatura pelo site', () => {
	const dados = { nivel: 2, forma: 'PIX' as const, nome: 'Bia Lima', cpf: '52998224725', email: 'bia@exemplo.com', telefone: '84999990002' };
	const idDoMembro = async () => (await sql()<{ id: string }[]>`SELECT id FROM membro ORDER BY criado_em DESC LIMIT 1`)[0].id;
	/** The member as the account page sees it (session limited to that subscription). */
	const ver = async (id: string) => (await membrosDaSessao({ email: dados.email, membroId: id }))[0];
	const pix = async (id: string) => pixDaMensalidade(await ver(id));
	/** Access link of the last e-mail sent: `/membros/entrar?t=...`. */
	const tokenDoUltimoEmail = () => /\/membros\/entrar\?t=([\w-]+)/.exec(emails.at(-1)?.text ?? '')?.[1] ?? null;

	it('Pix mensal: cadastro, primeiro Pix, aprovação, renovação bloqueada e cancelamento', async () => {
		const r = await assinar(dados);
		const id = await idDoMembro();
		expect(r).toMatchObject({ redirecionar: expect.stringContaining('/conta') });
		expect(emails.at(-1)?.text).toContain('/membros/entrar?t=');
		expect((await ver(id)).status).toBe('PENDENTE');

		const primeiro = await pix(id);
		expect(primeiro).toMatchObject({ valorCentavos: 12000, qrCode: 'pix-ORD1' });
		// pedir de novo devolve o mesmo Pix (e não trava a conexão única do banco)
		expect(await pix(id)).toMatchObject({ qrCode: 'pix-ORD1' });
		expect(chamadas.filter((c) => c === 'POST /v1/orders')).toHaveLength(1);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		const m = await ver(id);
		expect(m.status).toBe('ATIVA');
		expect(new Date(m.pagoAte!).getTime() - Date.now()).toBeGreaterThan(27 * 86_400_000);

		const ev = (await listarEventos(0, 50, 3)).find((e) => e.tipo === 'ASSINATURA_PAGA')!;
		expect(ev).toMatchObject({ assinaturaId: id, payload: { nivel: 2, forma: 'PIX', metodo: 'PIX', valorCentavos: 12000, cliente: { cpf: '52998224725' } } });
		expect(ev).not.toHaveProperty('pedidoId');

		// the next month can be paid right away (early), but not a second one ahead
		const antecipado = await pix(id);
		expect(antecipado).toMatchObject({ valorCentavos: 12000, qrCode: 'pix-ORD2' });
		pagarOrder('ORD2');
		await avisoOrder('ORD2');
		expect(new Date((await ver(id)).pagoAte!).getTime() - Date.now()).toBeGreaterThan(55 * 86_400_000);
		await expect(pix(id)).rejects.toThrow(/próximo mês já está pago/);
		expect((await cancelarAssinatura(await ver(id))).status).toBe('CANCELADA');
		expect((await listarEventos(0, 50, 3)).some((e) => e.tipo === 'ASSINATURA_CANCELADA' && e.assinaturaId === id)).toBe(true);
	});

	it('CPF que já é membro: link de acesso só para o e-mail cadastrado', async () => {
		await assinar(dados);
		const id = await idDoMembro();
		await pix(id);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		emails.length = 0;
		// different email (anyone who knows the CPF): nothing is sent
		expect(await assinar({ ...dados, email: 'outro@exemplo.com' })).toEqual({ jaMembro: true });
		expect(emails).toHaveLength(0);
		// the registered email gets an access link (not within a minute of the one sent at sign-up)
		expect(await assinar(dados)).toEqual({ jaMembro: true });
		expect(emails).toHaveLength(0);
		await sql()`DELETE FROM membro_login`;
		expect(await assinar(dados)).toEqual({ jaMembro: true });
		expect(emails[0].to).toEqual(['bia@exemplo.com']);
		expect(tokenDoUltimoEmail()).not.toBeNull();
	});

	it('Pix pago depois de cancelar a assinatura não reativa: é devolvido', async () => {
		await assinar(dados);
		const id = await idDoMembro();
		await pix(id);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		await sql()`UPDATE membro SET pago_ate = now() + interval '2 days'`;
		await pix(id); // ORD2, next month's
		// cancelling also cancels the open Pix at Mercado Pago
		await cancelarAssinatura(await ver(id));
		expect(orders.get('ORD2')?.status).toBe('canceled');
		// even if it gets paid (the cancel failed there), it does not reactivate and goes back to the customer
		await sql()`UPDATE mp_pagamento SET status = 'PENDENTE' WHERE mp_order_id = 'ORD2'`;
		orders.get('ORD2')!.status = 'action_required';
		pagarOrder('ORD2');
		expect(await (await avisoOrder('ORD2')).json()).toMatchObject({ resultado: 'ESTORNAR' });
		expect((await ver(id)).status).toBe('CANCELADA');
		const [pg] = await sql()`SELECT status FROM mp_pagamento WHERE mp_order_id = 'ORD2'`;
		expect(pg.status).toBe('ESTORNADO');
		expect((await listarEventos(0, 50, 3)).filter((e) => e.tipo === 'ASSINATURA_PAGA')).toHaveLength(1);
	});

	it('cobrança do cartão depois de cancelada fica para devolver e vira alerta', async () => {
		await assinar({ ...dados, forma: 'CARTAO' });
		await sql()`UPDATE membro SET status = 'CANCELADA'`;
		cobrancaMp = { id: 7, preapproval_id: 'PRE1', transaction_amount: 120, payment: { id: 999, status: 'approved' } };
		pagamentoMp = { id: 999, status: 'approved', transaction_amount: 120, date_approved: new Date().toISOString() };
		expect(await processarCobrancaMp('7')).toBe('ESTORNAR');
		await sql()`UPDATE mp_pagamento SET atualizado_em = now() - interval '1 hour'`;
		expect((await estadoDaSincronizacao()).pagamentosParaResolver).toBe(1);
		expect((await listarEventos(0, 50, 3)).some((e) => e.tipo === 'ASSINATURA_PAGA')).toBe(false);
	});

	it('checkout page, card: authorized with the card token, then the first charge activates it', async () => {
		const r = await assinar({ ...dados, forma: 'CARTAO', nivel: 3 }, { cardToken: 'tok-ok' });
		expect(r).toMatchObject({ redirecionar: expect.stringContaining('/conta') });
		expect(preapprovalBodies.at(-1)).toMatchObject({ card_token_id: 'tok-ok', status: 'authorized' });
		const id = await idDoMembro();
		expect((await sql()`SELECT mp_assinatura, mp_link FROM membro WHERE id = ${id}`)[0]).toEqual({ mp_assinatura: 'PRE1', mp_link: null });

		cobrancaMp = { id: 8, preapproval_id: 'PRE1', transaction_amount: 180, payment: { id: 1000, status: 'approved' } };
		pagamentoMp = { id: 1000, status: 'approved', transaction_amount: 180, date_approved: new Date().toISOString() };
		expect(await processarCobrancaMp('8')).toBe('APROVADO');
		expect((await ver(id)).status).toBe('ATIVA');
	});

	it('checkout page, card refused: nothing is saved', async () => {
		await expect(assinar({ ...dados, forma: 'CARTAO' }, { cardToken: 'tok-recusa' })).rejects.toMatchObject({ code: 'PAGAMENTO_RECUSADO', status: 402 });
		expect((await sql()`SELECT count(*)::int AS n FROM membro`)[0].n).toBe(0);
		expect(emails).toHaveLength(0);
	});

	it('checkout page, Pix: the answer carries the first month code', async () => {
		const r = await assinar(dados, {});
		expect(r).toMatchObject({ redirecionar: expect.stringContaining('/conta'), pix: { valorCentavos: 12000, qrCode: 'pix-ORD1', status: 'PENDENTE' } });
	});

	it('checkout first step: an active subscription on the CPF stops there, saving nothing', async () => {
		expect(await verificarCadastro(dados)).toEqual({ ok: true });
		await assinar(dados);
		await sql()`UPDATE membro SET status = 'ATIVA'`;
		await sql()`DELETE FROM membro_login`; // the sign-up's own link would hit the one-a-minute limit
		emails.length = 0;
		expect(await verificarCadastro(dados)).toEqual({ jaMembro: true });
		expect(emails).toHaveLength(1); // access link to the registered e-mail
		expect(await verificarCadastro({ ...dados, email: 'outro@exemplo.com' })).toEqual({ jaMembro: true });
		expect(emails).toHaveLength(1);
	});

	describe('plan change', () => {
		/** Active Pix member on plan `nivel` (first month paid). */
		const activePix = async (nivel: number) => {
			await assinar({ ...dados, nivel });
			const id = await idDoMembro();
			await pix(id);
			pagarOrder(`ORD${nOrder}`);
			await avisoOrder(`ORD${nOrder}`);
			return id;
		};
		/** Active card member on plan `nivel` (first charge approved). */
		const activeCard = async (nivel: number) => {
			await assinar({ ...dados, forma: 'CARTAO', nivel }, { cardToken: 'tok-ok' });
			const id = await idDoMembro();
			await charge(String(assinaturaMp.id), 6000 * nivel, 500);
			return id;
		};
		const charge = async (preapproval: string, cents: number, n: number) => {
			cobrancaMp = { id: n, preapproval_id: preapproval, transaction_amount: cents / 100, payment: { id: 10_000 + n, status: 'approved' } };
			pagamentoMp = { id: 10_000 + n, status: 'approved', transaction_amount: cents / 100, date_approved: new Date().toISOString() };
			return processarCobrancaMp(String(n));
		};
		const paidEvents = async () => (await listarEventos(0, 50, 3)).filter((e) => e.tipo === 'ASSINATURA_PAGA');

		it('downgrade by Pix: nothing charged now, the next Pix uses the new price and applies the plan', async () => {
			const id = await activePix(2);
			expect(await trocarPlano(await ver(id), 1)).toEqual({ ok: true });
			expect((await ver(id)).troca).toEqual({ nivel: 1, imediata: false });
			expect((await ver(id)).nivel).toBe(2);

			const next = await pix(id);
			expect(next.valorCentavos).toBe(6000);
			pagarOrder(`ORD${nOrder}`);
			await avisoOrder(`ORD${nOrder}`);
			expect(await ver(id)).toMatchObject({ nivel: 1, troca: null });
			const last = (await paidEvents()).at(-1)!;
			expect(last.payload).toMatchObject({ nivel: 1, valorCentavos: 6000 });
			expect(last.payload).not.toHaveProperty('imediato');
		});

		it('downgrade by card changes the monthly amount in Mercado Pago; undo puts it back', async () => {
			const id = await activeCard(3);
			await trocarPlano(await ver(id), 1);
			expect(preapprovalPuts.at(-1)).toMatchObject({ id: 'PRE1', auto_recurring: { transaction_amount: 60 } });
			await trocarPlano(await ver(id), 3);
			expect(preapprovalPuts.at(-1)).toMatchObject({ id: 'PRE1', auto_recurring: { transaction_amount: 180 } });
			expect((await ver(id)).troca).toBeNull();
		});

		it('upgrade by Pix: needs the store PC on contract 5, then starts now when paid', async () => {
			const id = await activePix(1);
			await expect(trocarPlano(await ver(id), 3, { forma: 'PIX' })).rejects.toMatchObject({ code: 'STATUS_INVALIDO' });
			await sql()`UPDATE pdv_sync SET versao_pdv = 5`;
			const r = await trocarPlano(await ver(id), 3, { forma: 'PIX' });
			expect(r).toMatchObject({ pix: { valorCentavos: 18000 } });
			expect((await ver(id)).troca).toEqual({ nivel: 3, imediata: true });

			pagarOrder(`ORD${nOrder}`);
			await avisoOrder(`ORD${nOrder}`);
			const m = await ver(id);
			expect(m).toMatchObject({ nivel: 3, troca: null });
			// a new month from now, not appended after the month already running
			expect(new Date(m.pagoAte!).getTime() - Date.now()).toBeLessThan(32 * 86_400_000);
			expect((await paidEvents()).at(-1)!.payload).toMatchObject({ nivel: 3, valorCentavos: 18000, imediato: true });
		});

		it('upgrade by card: a new card subscription; the old one is cancelled without cancelling the member', async () => {
			const id = await activeCard(1);
			await sql()`UPDATE pdv_sync SET versao_pdv = 5`;
			expect(await trocarPlano(await ver(id), 2, { forma: 'CARTAO', cardToken: 'tok-ok' })).toMatchObject({ redirecionar: expect.stringContaining('/conta') });
			expect((await sql()`SELECT mp_assinatura FROM membro WHERE id = ${id}`)[0].mp_assinatura).toBe('PRE2');
			expect(preapprovalPuts).toContainEqual({ id: 'PRE1', status: 'cancelled' });

			const notice = await webhook({
				request: new Request('http://localhost/api/mercadopago/webhook', { method: 'POST', body: JSON.stringify({ type: 'subscription_preapproval', data: { id: 'PRE1' } }) }),
				url: new URL('http://localhost/api/mercadopago/webhook'),
			} as never);
			expect(await notice.json()).toMatchObject({ resultado: 'SUBSTITUIDA' });
			expect((await ver(id)).status).toBe('ATIVA');

			expect(await charge('PRE2', 12000, 501)).toBe('APROVADO');
			expect(await ver(id)).toMatchObject({ nivel: 2, troca: null });
			expect((await paidEvents()).at(-1)!.payload).toMatchObject({ nivel: 2, imediato: true, mpAssinatura: 'PRE2' });
		});

		it('upgrade by card refused: nothing changes', async () => {
			const id = await activeCard(1);
			await sql()`UPDATE pdv_sync SET versao_pdv = 5`;
			await expect(trocarPlano(await ver(id), 3, { forma: 'CARTAO', cardToken: 'tok-recusa' })).rejects.toMatchObject({ code: 'PAGAMENTO_RECUSADO' });
			expect(await ver(id)).toMatchObject({ nivel: 1, troca: null });
			expect((await sql()`SELECT mp_assinatura FROM membro WHERE id = ${id}`)[0].mp_assinatura).toBe('PRE1');
		});
	});

	it('cartão recorrente: checkout do Mercado Pago, cobrança mensal uma vez só e cancelamento lá', async () => {
		const r = await assinar({ ...dados, forma: 'CARTAO', nivel: 3 });
		expect((r as { redirecionar: string }).redirecionar).toContain('mercadopago.com.br/subscriptions/checkout');
		const id = await idDoMembro();
		cobrancaMp = { id: 6114264375, preapproval_id: 'PRE1', transaction_amount: 180, payment: { id: 1325000000, status: 'approved' } };
		pagamentoMp = { id: 1325000000, status: 'approved', transaction_amount: 180, date_approved: new Date().toISOString() };
		expect(await processarCobrancaMp('6114264375')).toBe('APROVADO');
		expect(await processarCobrancaMp('6114264375')).toBe('REPETIDO');
		const ev = (await listarEventos(0, 50, 3)).filter((e) => e.tipo === 'ASSINATURA_PAGA');
		expect(ev).toHaveLength(1);
		expect(ev[0]).toMatchObject({ assinaturaId: id, payload: { nivel: 3, forma: 'CARTAO', metodo: 'CREDITO', mpAssinatura: 'PRE1', pagamentoId: '1325000000' } });

		// cancelado no app do Mercado Pago: o aviso da assinatura cancela aqui e avisa o PDV
		assinaturaMp = { ...assinaturaMp, status: 'cancelled' };
		const aviso = await webhook({
			request: new Request('http://localhost/api/mercadopago/webhook', { method: 'POST', body: JSON.stringify({ type: 'subscription_preapproval', data: { id: 'PRE1' } }) }),
			url: new URL('http://localhost/api/mercadopago/webhook'),
		} as never);
		expect(await aviso.json()).toMatchObject({ resultado: 'CANCELADA' });
		expect((await listarEventos(0, 50, 3)).some((e) => e.tipo === 'ASSINATURA_CANCELADA')).toBe(true);
	});

	it('cadastro novo com o mesmo CPF substitui o que não pagou', async () => {
		await assinar(dados);
		await pix(await idDoMembro());
		await assinar({ ...dados, nivel: 3 });
		const linhas = await sql()`SELECT nivel, status FROM membro ORDER BY criado_em`;
		expect(linhas.map((l) => `${l.nivel}:${l.status}`)).toEqual(['2:CANCELADA', '3:PENDENTE']);
		expect(orders.get('ORD1')?.status).toBe('canceled'); // o Pix do cadastro antigo não fica pagável
		expect((await listarEventos(0, 50, 3)).some((e) => e.tipo === 'ASSINATURA_CANCELADA')).toBe(false); // nunca chegou ao PDV
	});

	it('assinatura do site cancelada no balcão do PDV para de ser cobrada aqui', async () => {
		await assinar(dados);
		const id = await idDoMembro();
		await pix(id);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		await receberEstoque(envio({ assinaturasCanceladas: [id] }), 3);
		expect((await ver(id)).status).toBe('CANCELADA');
		await sql()`UPDATE membro SET pago_ate = now() + interval '3 days'`;
		expect((await faxinaDasAssinaturas()).lembretes).toBe(0);
		await expect(pix(id)).rejects.toThrow(/cancelada/);
	});

	it('mensalidade recusada pelo PDV vira alerta de saúde', async () => {
		await assinar(dados);
		await pix(await idDoMembro());
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		const ev = (await listarEventos(0, 50, 3)).find((e) => e.tipo === 'ASSINATURA_PAGA')!;
		await confirmarEventos([{ eventoId: ev.id, status: 'RECUSADO', motivo: 'PLANO_INEXISTENTE' }], 3);
		expect((await estadoDaSincronizacao()).pagamentosParaResolver).toBe(1);
	});

	it('faxina: lembrete do Pix 5 dias antes, uma vez só, com link de acesso de 7 dias', async () => {
		await assinar(dados);
		await sql()`UPDATE membro SET status = 'ATIVA', pago_ate = now() + interval '3 days'`;
		emails.length = 0;
		expect((await faxinaDasAssinaturas()).lembretes).toBe(1);
		expect(emails[0].subject).toBe('Seu Pix de renovação | Jokenpo');
		expect(emails[0].text).toContain('/membros/entrar?t=');
		expect((await faxinaDasAssinaturas()).lembretes).toBe(0);
		const [link] = await sql()<{ expira_em: Date }[]>`SELECT expira_em FROM membro_login ORDER BY criado_em DESC LIMIT 1`;
		expect(link.expira_em.getTime() - Date.now()).toBeGreaterThan(6 * 86_400_000);
	});
});

describe('login do membro por e-mail', () => {
	const dados = { nivel: 2, forma: 'PIX' as const, nome: 'Bia Lima', cpf: '52998224725', email: 'bia@exemplo.com', telefone: '84999990002' };
	const tokenDoEmail = () => /\/membros\/entrar\?t=([\w-]+)/.exec(emails.at(-1)?.text ?? '')?.[1] ?? null;

	it('e-mail de membro recebe o link; e-mail desconhecido não recebe nada', async () => {
		await assinar(dados);
		await sql()`DELETE FROM membro_login`; // the sign-up e-mail already carried a link
		emails.length = 0;
		expect(await pedirLinkDeLogin('ninguem@exemplo.com')).toBe(false);
		expect(emails).toHaveLength(0);
		expect(await pedirLinkDeLogin('bia@exemplo.com')).toBe(true);
		expect(emails[0]).toMatchObject({ to: ['bia@exemplo.com'], subject: 'Seu link para entrar na Jokenpo' });
		expect(emails[0].text).toContain('15 minutos');
		expect(tokenDoEmail()).not.toBeNull();
	});

	it('limita a um link por minuto e cinco por hora por e-mail', async () => {
		await assinar(dados);
		await sql()`DELETE FROM membro_login`;
		emails.length = 0;
		expect(await pedirLinkDeLogin('bia@exemplo.com')).toBe(true);
		expect(await pedirLinkDeLogin('bia@exemplo.com')).toBe(false); // too soon
		for (let i = 0; i < 4; i++) {
			await sql()`UPDATE membro_login SET criado_em = criado_em - interval '2 minutes'`;
			expect(await pedirLinkDeLogin('bia@exemplo.com')).toBe(true);
		}
		await sql()`UPDATE membro_login SET criado_em = criado_em - interval '2 minutes'`;
		expect(await pedirLinkDeLogin('bia@exemplo.com')).toBe(false); // fifth in the hour was the last
		expect(emails).toHaveLength(5);
	});

	it('o link vale uma vez só, expira e abre a sessão do e-mail', async () => {
		await assinar(dados);
		await sql()`DELETE FROM membro_login`;
		await pedirLinkDeLogin('bia@exemplo.com');
		const token = tokenDoEmail()!;
		expect(await consumirLink('errado')).toBeNull();
		expect(await consumirLink(token)).toEqual({ email: 'bia@exemplo.com', meta: null });
		expect(await consumirLink(token)).toBeNull(); // single use
		await sql()`UPDATE membro_login SET usado_em = NULL, expira_em = now() - interval '1 second'`;
		expect(await consumirLink(token)).toBeNull(); // expired
		const sessao = await abrirSessao('bia@exemplo.com');
		expect(await sessaoDoCookie(sessao.valor)).toEqual({ email: 'bia@exemplo.com', membroId: null });
		expect(await sessaoDoCookie('outro')).toBeNull();
		await encerrarSessao(sessao.valor);
		expect(await sessaoDoCookie(sessao.valor)).toBeNull();
		const velha = await abrirSessao('bia@exemplo.com');
		await sql()`UPDATE membro_sessao SET expira_em = now() - interval '1 second'`;
		expect(await sessaoDoCookie(velha.valor)).toBeNull();
	});

	it('sessão do cadastro vê só a assinatura nova; a do e-mail confirmado vê tudo, com os pedidos', async () => {
		const r = await assinar(dados);
		const cadastro = await sessaoDoCookie((r as { sessao: { valor: string } }).sessao.valor);
		expect(cadastro?.membroId).not.toBeNull();
		expect((await membroDaSessao(cadastro!))?.status).toBe('PENDENTE');
		expect(await pedidosDaSessao(cadastro!)).toEqual([]);

		// a subscription of someone else's e-mail does not show up
		await sql()`UPDATE membro SET status = 'ATIVA'`;
		await sql()`INSERT INTO membro (id, nivel, forma, nome, cpf, email, telefone) VALUES (gen_random_uuid(), 1, 'PIX', 'Outra Pessoa', '11144477735', 'outra@exemplo.com', '84999990003')`;
		const confirmada = { email: 'bia@exemplo.com', membroId: null };
		const membros = await membrosDaSessao(confirmada);
		expect(membros.map((m) => m.nome)).toEqual(['Bia Lima']);

		// order made with the member's e-mail shows up
		const pedido = await cloudPdv.criarPedido({ nomeContato: 'Bia Lima', telefoneContato: '84999990002', emailContato: 'Bia@Exemplo.com', itens: [{ produtoId: 'p1', quantidade: 1 }] });
		const pedidos = await pedidosDaSessao(confirmada);
		expect(pedidos).toHaveLength(1);
		expect(pedidos[0]).toMatchObject({ id: pedido.id, numero: pedido.numero, status: 'AGUARDANDO_PAGAMENTO' });
	});

	it('saldo informado pelo PDV aparece, some quando o ciclo sai da lista e o ciclo acabado não é mostrado', async () => {
		await assinar(dados);
		const [{ id }] = await sql()<{ id: string }[]>`SELECT id FROM membro`;
		const sessao = { email: 'bia@exemplo.com', membroId: null };
		expect((await membroDaSessao(sessao))?.saldo).toBeNull();
		const saldo = {
			assinaturaId: id, cicloInicio: new Date(Date.now() - 5 * 86_400_000).toISOString(), cicloFim: new Date(Date.now() + 25 * 86_400_000).toISOString(),
			inscricoesTotal: 8, inscricoesRestantes: 5, consumacaoTotalCentavos: 2000, consumacaoRestanteCentavos: 1250,
		};
		await receberEstoque(envio({ saldosAssinaturas: [saldo] }), 3);
		expect((await membroDaSessao(sessao))?.saldo).toMatchObject({ inscricoesRestantes: 5, consumacaoRestanteCentavos: 1250 });
		// older PDV (field absent): keeps what it had
		await receberEstoque(envio(), 3);
		expect((await membroDaSessao(sessao))?.saldo).not.toBeNull();
		// ended cycle: not shown
		await sql()`UPDATE membro SET saldo = jsonb_set(saldo, '{cicloFim}', to_jsonb(${new Date(Date.now() - 1000).toISOString()}::text))`;
		expect((await membroDaSessao(sessao))?.saldo).toBeNull();
		// complete list without the subscription: cleared
		await receberEstoque(envio({ saldosAssinaturas: [] }), 3);
		const [linha] = await sql()`SELECT saldo, saldo_em FROM membro WHERE id = ${id}`;
		expect(linha).toEqual({ saldo: null, saldo_em: null });
	});
});

describe('coupons', () => {
	const cpf = '52998224725';
	const customerHash = hashCpf(cpf);
	const memberEmail = 'bia@exemplo.com';
	const baseMember = { nivel: 2, nome: 'Bia Lima', cpf, email: memberEmail, telefone: '84999990002' };
	const coupon = { code: 'SAVE10', discountBp: 1000 };
	const cartao = (token: string, parcelas = 1) =>
		({ meio: 'credit_card', token, metodoId: 'master', parcelas, identificacao: { type: 'CPF', number: cpf } }) as const;

	beforeEach(async () => {
		await receberEstoque(envio({ loja: { acrescimoCartaoBp: 0, descontoPixBp: 500, planos, coupons: [coupon] } }), 6);
		await sql()`INSERT INTO pdv_customer (id, cpf_hash, first_name, email) VALUES ('cust-bia', ${customerHash}, 'Bia', ${memberEmail})`;
	});

	it('applies coupon to shop Pix, credit card, and Mercado Pago balance orders and blocks second use across orders and memberships', async () => {
		const orderPix = await cloudPdv.criarPedido(
			{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Bia Lima', telefoneContato: '84999990001', emailContato: memberEmail },
			{ coupon: { code: ' save10 ', customer: customerHash } },
		);
		expect(orderPix).toMatchObject({ totalCentavos: 2250, totalPixCentavos: 2137, couponBp: 1000 });
		expect(await pagarPedido(orderPix.id, { meio: 'pix' })).toMatchObject({ pagamento: { valorCentavos: 2137 } });
		expect(orders.get('ORD1')).toMatchObject({ total_amount: '21.37' });
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		const events = await listarEventos(0, 50, 6);
		expect(events.find((e) => e.tipo === 'PEDIDO_CRIADO')?.payload).toMatchObject({ descontoPixBp: 500, couponBp: 1000 });
		expect(events.find((e) => e.tipo === 'PAGAMENTO_APROVADO')?.payload).toMatchObject({ valorCentavos: 2137, metodo: 'PIX' });

		// Redeemed coupon is blocked for subsequent shop orders and memberships
		await expect(
			cloudPdv.criarPedido(
				{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Bia Lima', telefoneContato: '84999990002', emailContato: memberEmail },
				{ coupon: { code: 'SAVE10', customer: customerHash } },
			),
		).rejects.toMatchObject({ code: 'DADOS_INVALIDOS', details: { campo: 'coupon' } });
		await expect(membershipCoupon(memberEmail, cpf, 'SAVE10')).rejects.toMatchObject({ code: 'DADOS_INVALIDOS', details: { campo: 'coupon' } });

		// Credit card and Mercado Pago balance on fresh customers
		const cardHash = hashCpf('11144477735');
		const orderCard = await cloudPdv.criarPedido(
			{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Carlos Silva', telefoneContato: '84999990003', emailContato: 'carlos@exemplo.com' },
			{ coupon: { code: 'SAVE10', customer: cardHash } },
		);
		expect(await pagarPedido(orderCard.id, cartao('tok-ok', 2))).toMatchObject({ status: 'APROVADO', pagamento: { valorCentavos: 2250 } });
		expect(orders.get('ORD2')).toMatchObject({ total_amount: '22.50' });

		const walletHash = hashCpf('39053344705');
		const orderWallet = await cloudPdv.criarPedido(
			{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Diego Costa', telefoneContato: '84999990004', emailContato: 'diego@exemplo.com' },
			{ coupon: { code: 'SAVE10', customer: walletHash } },
		);
		expect(await carteiraDoPedido(orderWallet.id)).toEqual({ preferenciaId: 'PREF1' });
		expect(preferencias[0]).toMatchObject({ items: [{ unit_price: 22.5 }] });
		pagamentoMp = {
			id: 700, status: 'approved', transaction_amount: 22.5, date_approved: new Date().toISOString(),
			external_reference: `ped-${orderWallet.id}`, payment_type_id: 'account_money', metadata: { canal: 'carteira' },
		};
		expect(await (await avisoPagamento('700')).json()).toMatchObject({ resultado: 'APROVADO' });
	});

	it('rejects coupons when PDV contract < 6 and releases unredeemed or store-refused coupons for reuse', async () => {
		await receberEstoque(envio({ loja: { acrescimoCartaoBp: 0, descontoPixBp: 500, planos, coupons: [coupon] } }), 5);
		await expect(
			cloudPdv.criarPedido(
				{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Bia Lima', telefoneContato: '84999990001', emailContato: memberEmail },
				{ coupon: { code: 'SAVE10', customer: customerHash } },
			),
		).rejects.toMatchObject({ code: 'DADOS_INVALIDOS', details: { campo: 'coupon' } });

		await receberEstoque(envio({ loja: { acrescimoCartaoBp: 0, descontoPixBp: 500, planos, coupons: [coupon] } }), 6);
		const expiredOrder = await cloudPdv.criarPedido(
			{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Bia Lima', telefoneContato: '84999990001', emailContato: memberEmail },
			{ coupon: { code: 'SAVE10', customer: customerHash } },
		);
		await sql()`UPDATE pdv_pedido SET criado_em = now() - interval '40 minutes' WHERE id = ${expiredOrder.id}`;

		// Expired unpaid order frees the coupon for a new order
		const secondOrder = await cloudPdv.criarPedido(
			{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Bia Lima', telefoneContato: '84999990002', emailContato: memberEmail },
			{ coupon: { code: 'SAVE10', customer: customerHash } },
		);
		expect(await pagarPedido(secondOrder.id, cartao('tok-ok'))).toMatchObject({ status: 'APROVADO' });

		// Store refuses the paid order (e.g. out of stock): refunded and coupon is released again
		const [createdEv, paidEv] = await listarEventos(0, 50, 6);
		const { estornar } = await confirmarEventos([
			{ eventoId: createdEv.id, status: 'RECUSADO', motivo: 'ESTOQUE_INSUFICIENTE', pedido: { pedidoId: secondOrder.id, numeroPdv: 44, status: 'RECUSADO', validoAte: null, motivo: 'Sem estoque' } },
			{ eventoId: paidEv.id, status: 'RECUSADO', motivo: 'PEDIDO_ENCERRADO', pedido: { pedidoId: secondOrder.id, numeroPdv: 44, status: 'RECUSADO', validoAte: null, motivo: 'Sem estoque' } },
		], 6);
		expect(estornar).toBe(1);

		const retriedOrder = await cloudPdv.criarPedido(
			{ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Bia Lima', telefoneContato: '84999990003', emailContato: memberEmail },
			{ coupon: { code: 'SAVE10', customer: customerHash } },
		);
		expect(retriedOrder.totalCentavos).toBe(2250);
	});

	it('Pix membership with coupon discounts only the first month and blocks reuse even after cancellation', async () => {
		const res = await assinar({ ...baseMember, forma: 'PIX' }, {}, { coupon, customer: customerHash });
		expect(res).toMatchObject({ pix: { valorCentavos: 10800, qrCode: 'pix-ORD1', status: 'PENDENTE' } });
		const [{ id }] = await sql()<{ id: string }[]>`SELECT id FROM membro`;
		pagarOrder('ORD1');
		await avisoOrder('ORD1');

		const memberAfterFirst = (await membrosDaSessao({ email: memberEmail, membroId: id }))[0];
		expect(memberAfterFirst.status).toBe('ATIVA');
		expect(memberAfterFirst.initialCouponBp).toBeNull();

		// Second month Pix charges full normal plan price (12000)
		const secondPix = await pixDaMensalidade(memberAfterFirst);
		expect(secondPix).toMatchObject({ valorCentavos: 12000, qrCode: 'pix-ORD2' });

		// Even after cancelling, the same customer cannot reuse the coupon
		await cancelarAssinatura(memberAfterFirst);
		await expect(membershipCoupon(memberEmail, cpf, 'SAVE10')).rejects.toMatchObject({ code: 'DADOS_INVALIDOS', details: { campo: 'coupon' } });
	});

	it('Card membership with coupon charges discounted first month, activates renewal scheduled for pago_ate at full price, and bills month 2 normally', async () => {
		const signup = await assinar(
			{ ...baseMember, forma: 'CARTAO' },
			{},
			{ coupon, customer: customerHash, firstPayment: cartao('tok-ok', 1) },
		);
		expect(signup).toMatchObject({ redirecionar: expect.stringContaining('/conta?pago=cartao-cupom') });
		expect(orders.get('ORD1')).toMatchObject({ total_amount: '108.00' });
		expect(preapprovalBodies).toHaveLength(0);

		const [{ id }] = await sql()<{ id: string }[]>`SELECT id FROM membro`;
		const activeMember = (await membrosDaSessao({ email: memberEmail, membroId: id }))[0];
		expect(activeMember).toMatchObject({ status: 'ATIVA', renewalPending: true, initialCardPending: false });
		expect((await sql()`SELECT mp_assinatura, renewable_from, pago_ate FROM membro WHERE id = ${id}`)[0].mp_assinatura).toBeNull();

		// Activate recurring card renewal: schedules start_date for pago_ate at normal full price (12000)
		const renewal = await activateCardRenewal(activeMember, 'tok-ok');
		expect(renewal).toEqual({ redirecionar: '/conta?pago=renovacao' });
		expect(preapprovalBodies.at(-1)).toMatchObject({
			card_token_id: 'tok-ok',
			status: 'authorized',
			auto_recurring: { transaction_amount: 120, start_date: activeMember.pagoAte },
		});
		const refreshed = (await membrosDaSessao({ email: memberEmail, membroId: id }))[0];
		expect(refreshed.renewalPending).toBe(false);

		// Month 2 recurring charge arrives from Mercado Pago at full price
		cobrancaMp = { id: 81, preapproval_id: 'PRE1', transaction_amount: 120, payment: { id: 8801, status: 'approved' } };
		pagamentoMp = { id: 8801, status: 'approved', transaction_amount: 120, date_approved: new Date().toISOString() };
		expect(await processarCobrancaMp('81')).toBe('APROVADO');
		const paidEvents = (await listarEventos(0, 50, 6)).filter((e) => e.tipo === 'ASSINATURA_PAGA');
		expect(paidEvents.map((e) => e.payload.valorCentavos)).toEqual([10800, 12000]);
	});

	it('activateCardRenewal omits start_date once pago_ate has passed and rejects refused card without saving mp_assinatura', async () => {
		await assinar(
			{ ...baseMember, forma: 'CARTAO' },
			{},
			{ coupon, customer: customerHash, firstPayment: cartao('tok-ok', 1) },
		);
		const [{ id }] = await sql()<{ id: string }[]>`SELECT id FROM membro`;
		const member = (await membrosDaSessao({ email: memberEmail, membroId: id }))[0];

		await expect(activateCardRenewal(member, 'tok-recusa')).rejects.toMatchObject({ code: 'PAGAMENTO_RECUSADO', status: 402 });
		expect((await sql()`SELECT mp_assinatura FROM membro WHERE id = ${id}`)[0].mp_assinatura).toBeNull();

		await sql()`UPDATE membro SET pago_ate = now() - interval '1 hour' WHERE id = ${id}`;
		await activateCardRenewal((await membrosDaSessao({ email: memberEmail, membroId: id }))[0], 'tok-ok');
		expect(preapprovalBodies.at(-1)?.auto_recurring).not.toHaveProperty('start_date');
	});

	it('Card membership with coupon refused on first charge cancels pending record and releases coupon for retry', async () => {
		await expect(
			assinar({ ...baseMember, forma: 'CARTAO' }, {}, { coupon, customer: customerHash, firstPayment: cartao('tok-recusa', 1) }),
		).rejects.toMatchObject({ code: 'PAGAMENTO_RECUSADO', status: 402 });
		const [row] = await sql()`SELECT status, initial_card_pending FROM membro`;
		expect(row).toEqual({ status: 'CANCELADA', initial_card_pending: false });

		// Customer can immediately retry with a valid card and the same coupon
		const retry = await assinar(
			{ ...baseMember, forma: 'CARTAO' },
			{},
			{ coupon, customer: customerHash, firstPayment: cartao('tok-ok', 1) },
		);
		expect(retry).toMatchObject({ redirecionar: expect.stringContaining('/conta?pago=cartao-cupom') });
	});

	it('Card membership in review blocks duplicate signups and resolves via webhook approval or failure', async () => {
		const pending = await assinar(
			{ ...baseMember, forma: 'CARTAO' },
			{},
			{ coupon, customer: customerHash, firstPayment: cartao('tok-analise', 1) },
		);
		expect(pending).toMatchObject({ redirecionar: expect.stringContaining('/conta?pago=cartao-analise') });
		const [{ id }] = await sql()<{ id: string }[]>`SELECT id FROM membro`;
		expect((await membrosDaSessao({ email: memberEmail, membroId: id }))[0].initialCardPending).toBe(true);

		// Duplicate signup while in review is blocked
		await expect(
			assinar({ ...baseMember, forma: 'CARTAO' }, {}, { coupon, customer: customerHash, firstPayment: cartao('tok-ok', 1) }),
		).rejects.toMatchObject({ code: 'STATUS_INVALIDO', status: 409 });

		// Case A: review fails -> member cancelled, initial_card_pending cleared, coupon released
		orders.get('ORD1')!.status = 'failed';
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'EXPIRADO' });
		expect((await sql()`SELECT status, initial_card_pending FROM membro WHERE id = ${id}`)[0]).toEqual({ status: 'CANCELADA', initial_card_pending: false });
		expect(await membershipCoupon(memberEmail, cpf, 'SAVE10')).toMatchObject({ coupon });

		// Case B: second attempt goes into review, then resolves via reconciliation when webhook was missed
		await assinar({ ...baseMember, forma: 'CARTAO' }, {}, { coupon, customer: customerHash, firstPayment: cartao('tok-analise', 1) });
		const [{ id: secondId }] = await sql()<{ id: string }[]>`SELECT id FROM membro ORDER BY criado_em DESC LIMIT 1`;
		pagarOrder('ORD2');
		await sql()`UPDATE mp_pagamento SET consultado_em = now() - interval '1 minute' WHERE mp_order_id = 'ORD2'`;
		await reconcilePendingMembershipCard(secondId);
		const activated = (await membrosDaSessao({ email: memberEmail, membroId: secondId }))[0];
		expect(activated).toMatchObject({ status: 'ATIVA', renewalPending: true, initialCardPending: false });
		const [redemption] = await sql()`SELECT redeemed_at FROM site_coupon_redemption WHERE member_id = ${secondId}`;
		expect(redemption.redeemed_at).not.toBeNull();
	});

	it('faxinaDasAssinaturas sends card renewal reminder 5 days before pago_ate when mp_assinatura is null', async () => {
		await assinar(
			{ ...baseMember, forma: 'CARTAO' },
			{},
			{ coupon, customer: customerHash, firstPayment: cartao('tok-ok', 1) },
		);
		await sql()`UPDATE membro SET pago_ate = now() + interval '3 days'`;
		emails.length = 0;
		expect((await faxinaDasAssinaturas()).lembretes).toBe(1);
		expect(emails[0].subject).toBe('Ative sua renovação automática | Jokenpo');
		expect(emails[0].text).toContain('renovação automática no cartão');
		expect((await faxinaDasAssinaturas()).lembretes).toBe(0);
	});
});
