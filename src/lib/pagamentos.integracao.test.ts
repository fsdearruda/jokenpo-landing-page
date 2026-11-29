import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from './db';
import { assinar, cancelarPeloLink, faxinaDasAssinaturas, membroPeloLink, pixDaMensalidade } from './assinaturas';
import { conciliarPixVencidos, estornarPendentes, pixDoPedido, processarCobrancaMp } from './pagamentos';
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
let cobrancaMp: Record<string, unknown> = {};
let pagamentoMp: Record<string, unknown> = {};
let nOrder = 0;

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
		assinaturaMp = { id: 'PRE1', status: 'pending', external_reference: corpo.external_reference, init_point: 'https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=PRE1' };
		return resposta(assinaturaMp, 201);
	}
	if (url.pathname === '/preapproval/PRE1') {
		if (metodo === 'PUT') assinaturaMp = { ...assinaturaMp, status: corpo.status };
		return resposta(assinaturaMp);
	}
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
	await db`TRUNCATE pdv_produto, pdv_pedido, pdv_evento, pdv_limite_ip, mp_pagamento, membro`;
	await db`UPDATE pdv_sync SET pdv_seq = 0, eventos_aplicados_ate = 0, ultimo_contato_em = NULL, ultimo_estoque_em = NULL, alerta_chave = '', planos = NULL`;
	seq = 0;
	orders.clear();
	nOrder = 0;
	emails.length = 0;
	chamadas.length = 0;
	delete process.env.MP_WEBHOOK_SECRET;
	await receberEstoque(envio(), 3);
});

afterAll(async () => {
	vi.unstubAllGlobals();
	await sql().end();
});

/** Pedido criado no site e confirmado pela loja (PAGAMENTO_PENDENTE com o total no Pix). */
async function pedidoSeparado() {
	const p = await cloudPdv.criarPedido({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Souza', telefoneContato: '84999990000' });
	await receberEstoque(
		envio({ pedidos: [{ pedidoId: p.id, numeroPdv: 31, status: 'PAGAMENTO_PENDENTE', validoAte: new Date(Date.now() + 48 * 3_600_000).toISOString(), motivo: null, totalPixCentavos: 2375 }] }),
		3,
	);
	return p;
}

describe('Pix do pedido', () => {
	it('só oferece depois da loja separar, com o PC no contrato 3', async () => {
		const p = await cloudPdv.criarPedido({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Souza', telefoneContato: '84999990001' });
		expect((await cloudPdv.buscarPedido(p.id, true)).pagavelOnline).toBe(false);
		const separado = await pedidoSeparado();
		const lido = await cloudPdv.buscarPedido(separado.id, true);
		expect(lido).toMatchObject({ status: 'PAGAMENTO_PENDENTE', totalPixCentavos: 2375, pagavelOnline: true });
		expect((await cloudPdv.buscarPedido(separado.id, false)).pagavelOnline).toBe(false); // Mercado Pago desligado
		await receberEstoque(envio(), 2); // PC antigo
		expect((await cloudPdv.buscarPedido(separado.id, true)).pagavelOnline).toBe(false);
	});

	it('gera o Pix uma vez, aprova pelo aviso consultando o Mercado Pago e manda para o PDV', async () => {
		const p = await pedidoSeparado();
		const pix = await pixDoPedido(p.id, 'Ana@Exemplo.com');
		expect(pix).toMatchObject({ status: 'PENDENTE', valorCentavos: 2375, qrCode: 'pix-ORD1' });
		expect(orders.get('ORD1')).toMatchObject({ total_amount: '23.75', external_reference: `ped-${p.id}` });
		await pixDoPedido(p.id, 'ana@exemplo.com');
		expect(chamadas.filter((c) => c === 'POST /v1/orders')).toHaveLength(1);

		// aviso antes de pagar não aprova
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'PENDENTE' });
		pagarOrder('ORD1');
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'APROVADO' });
		expect(await (await avisoOrder('ORD1')).json()).toMatchObject({ resultado: 'APROVADO' }); // repetido

		expect((await cloudPdv.buscarPedido(p.id, true)).status).toBe('PAGO');
		const eventos = await listarEventos(0, 50, 3);
		const pagamento = eventos.filter((e) => e.tipo === 'PAGAMENTO_APROVADO');
		expect(pagamento).toHaveLength(1);
		expect(pagamento[0]).toMatchObject({ pedidoId: p.id, payload: { pagamentoId: 'PAY1', valorCentavos: 2375, metodo: 'PIX' } });
	});

	it('aviso de order que não é do site (maquininha do PDV) é ignorado', async () => {
		orders.set('ORDPOINT', { id: 'ORDPOINT', status: 'processed', status_detail: 'accredited', external_reference: 'cobranca-pdv', total_amount: '10.00', transactions: {} });
		expect(await (await avisoOrder('ORDPOINT')).json()).toMatchObject({ resultado: 'IGNORADO' });
	});

	it('loja recusou o pagamento: devolve o Pix e mostra o motivo', async () => {
		const p = await pedidoSeparado();
		await pixDoPedido(p.id, 'ana@exemplo.com');
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		const ev = (await listarEventos(0, 50, 3)).find((e) => e.tipo === 'PAGAMENTO_APROVADO')!;
		const { estornar } = await confirmarEventos([
			{ eventoId: ev.id, status: 'RECUSADO', motivo: 'PEDIDO_ENCERRADO', pedido: { pedidoId: p.id, numeroPdv: 31, status: 'CANCELADO', validoAte: null, motivo: 'Sem a cor pedida' } },
		], 3);
		expect(estornar).toBe(1);
		expect(await estornarPendentes()).toEqual({ estornados: 1, falhas: 0 });
		expect(chamadas).toContain('POST /v1/orders/ORD1/refund');
		const pedido = await cloudPdv.buscarPedido(p.id, true);
		expect(pedido).toMatchObject({ status: 'CANCELADO', motivo: 'Pagamento devolvido: Sem a cor pedida' });
		const [linha] = await sql()`SELECT status FROM mp_pagamento`;
		expect(linha.status).toBe('ESTORNADO');
	});

	it('Pix pago sem aviso (cliente fechou a página) é conciliado depois de vencer', async () => {
		const p = await pedidoSeparado();
		await pixDoPedido(p.id, 'ana@exemplo.com');
		pagarOrder('ORD1');
		await sql()`UPDATE mp_pagamento SET expira_em = now() - interval '10 minutes'`;
		expect(await conciliarPixVencidos()).toEqual({ conferidos: 1, aprovados: 1 });
		expect((await cloudPdv.buscarPedido(p.id, true)).status).toBe('PAGO');
		expect((await listarEventos(0, 50, 3)).filter((e) => e.tipo === 'PAGAMENTO_APROVADO')).toHaveLength(1);
		expect(await conciliarPixVencidos()).toEqual({ conferidos: 0, aprovados: 0 });
	});

	it('pedido que a loja cancelou não devolve o Pix ainda aberto', async () => {
		const p = await pedidoSeparado();
		await pixDoPedido(p.id, 'ana@exemplo.com');
		await receberEstoque(envio({ pedidos: [{ pedidoId: p.id, numeroPdv: 31, status: 'CANCELADO', validoAte: null, motivo: 'Desistiu' }] }), 3);
		await expect(pixDoPedido(p.id, 'ana@exemplo.com')).rejects.toThrow(/não está esperando pagamento/);
	});

	it('Pix vencendo é cancelado no Mercado Pago antes de gerar outro', async () => {
		const p = await pedidoSeparado();
		await pixDoPedido(p.id, 'ana@exemplo.com');
		await sql()`UPDATE mp_pagamento SET expira_em = now() + interval '1 minute'`;
		expect(await pixDoPedido(p.id, 'ana@exemplo.com')).toMatchObject({ qrCode: 'pix-ORD2' });
		expect(orders.get('ORD1')?.status).toBe('canceled');
		const linhas = await sql()`SELECT status FROM mp_pagamento ORDER BY criado_em`;
		expect(linhas.map((l) => l.status)).toEqual(['EXPIRADO', 'PENDENTE']);
	});

	it('loja já recebendo na comanda: o pedido volta a esperar pagamento (sem Pix online) e o Pix é devolvido', async () => {
		const p = await pedidoSeparado();
		await pixDoPedido(p.id, 'ana@exemplo.com');
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		expect((await cloudPdv.buscarPedido(p.id, true)).status).toBe('PAGO');
		const ev = (await listarEventos(0, 50, 3)).find((e) => e.tipo === 'PAGAMENTO_APROVADO')!;
		const validoAte = new Date(Date.now() + 40 * 3_600_000).toISOString();
		await confirmarEventos([
			{ eventoId: ev.id, status: 'RECUSADO', motivo: 'PAGAMENTO_EM_ANDAMENTO_NA_LOJA', pedido: { pedidoId: p.id, numeroPdv: 31, status: 'PAGAMENTO_PENDENTE', validoAte, motivo: null, totalPixCentavos: null } },
		], 3);
		const pedido = await cloudPdv.buscarPedido(p.id, true);
		expect(pedido).toMatchObject({ status: 'PAGAMENTO_PENDENTE', pagavelOnline: false, motivo: 'Pagamento devolvido: a loja já estava recebendo este pedido no balcão' });
		expect(await estornarPendentes()).toEqual({ estornados: 1, falhas: 0 });
	});

	it('devolução feita antes mas não gravada (409 do Mercado Pago) conta como devolvida', async () => {
		const p = await pedidoSeparado();
		await pixDoPedido(p.id, 'ana@exemplo.com');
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
	const linkDe = (r: { redirecionar: string } | { jaMembro: true }) => new URL((r as { redirecionar: string }).redirecionar);

	it('Pix mensal: cadastro, primeiro Pix, aprovação, renovação bloqueada e cancelamento', async () => {
		const r = await assinar(dados);
		const link = linkDe(r);
		const [id, t] = [link.searchParams.get('id')!, link.searchParams.get('t')!];
		expect(link.pathname).toBe('/membros/conta');
		expect(emails.at(-1)?.text).toContain(link.toString());
		expect(await membroPeloLink(id, 'errado')).toBeNull();
		expect((await membroPeloLink(id, t))?.status).toBe('PENDENTE');

		const pix = await pixDaMensalidade(id, t);
		expect(pix).toMatchObject({ valorCentavos: 12000, qrCode: 'pix-ORD1' });
		// pedir de novo devolve o mesmo Pix (e não trava a conexão única do banco)
		expect(await pixDaMensalidade(id, t)).toMatchObject({ qrCode: 'pix-ORD1' });
		expect(chamadas.filter((c) => c === 'POST /v1/orders')).toHaveLength(1);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		const m = (await membroPeloLink(id, t))!;
		expect(m.status).toBe('ATIVA');
		expect(new Date(m.pagoAte!).getTime() - Date.now()).toBeGreaterThan(27 * 86_400_000);

		const ev = (await listarEventos(0, 50, 3)).find((e) => e.tipo === 'ASSINATURA_PAGA')!;
		expect(ev).toMatchObject({ assinaturaId: id, payload: { nivel: 2, forma: 'PIX', metodo: 'PIX', valorCentavos: 12000, cliente: { cpf: '52998224725' } } });
		expect(ev).not.toHaveProperty('pedidoId');

		await expect(pixDaMensalidade(id, t)).rejects.toThrow(/libera 5 dias antes/);
		expect((await cancelarPeloLink(id, t)).status).toBe('CANCELADA');
		expect((await listarEventos(0, 50, 3)).some((e) => e.tipo === 'ASSINATURA_CANCELADA' && e.assinaturaId === id)).toBe(true);
	});

	it('CPF que já é membro: link de novo só para o e-mail cadastrado', async () => {
		const r = await assinar(dados);
		const link = linkDe(r);
		await pixDaMensalidade(link.searchParams.get('id')!, link.searchParams.get('t')!);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		emails.length = 0;
		// different email (anyone who knows the CPF): no email and the link is not rotated
		expect(await assinar({ ...dados, email: 'outro@exemplo.com' })).toEqual({ jaMembro: true });
		expect(emails).toHaveLength(0);
		expect(await membroPeloLink(link.searchParams.get('id'), link.searchParams.get('t'))).not.toBeNull();
		// the registered email gets a new link that replaces the old one
		expect(await assinar(dados)).toEqual({ jaMembro: true });
		expect(emails[0].to).toEqual(['bia@exemplo.com']);
		expect(await membroPeloLink(link.searchParams.get('id'), link.searchParams.get('t'))).toBeNull();
	});

	it('Pix pago depois de cancelar a assinatura não reativa: é devolvido', async () => {
		const r = await assinar(dados);
		const link = linkDe(r);
		const [id, t] = [link.searchParams.get('id')!, link.searchParams.get('t')!];
		await pixDaMensalidade(id, t);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		await sql()`UPDATE membro SET pago_ate = now() + interval '2 days'`;
		await pixDaMensalidade(id, t); // ORD2, next month's
		// cancelling also cancels the open Pix at Mercado Pago
		await cancelarPeloLink(id, t);
		expect(orders.get('ORD2')?.status).toBe('canceled');
		// even if it gets paid (the cancel failed there), it does not reactivate and goes back to the customer
		await sql()`UPDATE mp_pagamento SET status = 'PENDENTE' WHERE mp_order_id = 'ORD2'`;
		orders.get('ORD2')!.status = 'action_required';
		pagarOrder('ORD2');
		expect(await (await avisoOrder('ORD2')).json()).toMatchObject({ resultado: 'ESTORNAR' });
		expect((await membroPeloLink(id, t))?.status).toBe('CANCELADA');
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


	it('cartão recorrente: checkout do Mercado Pago, cobrança mensal uma vez só e cancelamento lá', async () => {
		const r = await assinar({ ...dados, forma: 'CARTAO', nivel: 3 });
		expect((r as { redirecionar: string }).redirecionar).toContain('mercadopago.com.br/subscriptions/checkout');
		const [{ id }] = await sql()`SELECT id FROM membro`;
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
		const r1 = await assinar(dados);
		const l1 = linkDe(r1);
		await pixDaMensalidade(l1.searchParams.get('id')!, l1.searchParams.get('t')!);
		await assinar({ ...dados, nivel: 3 });
		const linhas = await sql()`SELECT nivel, status FROM membro ORDER BY criado_em`;
		expect(linhas.map((l) => `${l.nivel}:${l.status}`)).toEqual(['2:CANCELADA', '3:PENDENTE']);
		expect(orders.get('ORD1')?.status).toBe('canceled'); // o Pix do cadastro antigo não fica pagável
		expect((await listarEventos(0, 50, 3)).some((e) => e.tipo === 'ASSINATURA_CANCELADA')).toBe(false); // nunca chegou ao PDV
	});

	it('e-mail fora do ar não troca o link de quem já é membro', async () => {
		const r = await assinar(dados);
		const link = linkDe(r);
		await pixDaMensalidade(link.searchParams.get('id')!, link.searchParams.get('t')!);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		delete process.env.RESEND_API_KEY;
		try {
			await expect(assinar(dados)).rejects.toThrow();
		} finally {
			process.env.RESEND_API_KEY = 're_teste';
		}
		expect(await membroPeloLink(link.searchParams.get('id'), link.searchParams.get('t'))).not.toBeNull();
	});

	it('assinatura do site cancelada no balcão do PDV para de ser cobrada aqui', async () => {
		const r = await assinar(dados);
		const link = linkDe(r);
		const [id, t] = [link.searchParams.get('id')!, link.searchParams.get('t')!];
		await pixDaMensalidade(id, t);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		await receberEstoque(envio({ assinaturasCanceladas: [id] }), 3);
		expect((await membroPeloLink(id, t))?.status).toBe('CANCELADA');
		await sql()`UPDATE membro SET pago_ate = now() + interval '3 days'`;
		expect((await faxinaDasAssinaturas()).lembretes).toBe(0);
		await expect(pixDaMensalidade(id, t)).rejects.toThrow(/cancelada/);
	});

	it('mensalidade recusada pelo PDV vira alerta de saúde', async () => {
		const r = await assinar(dados);
		const link = linkDe(r);
		await pixDaMensalidade(link.searchParams.get('id')!, link.searchParams.get('t')!);
		pagarOrder('ORD1');
		await avisoOrder('ORD1');
		const ev = (await listarEventos(0, 50, 3)).find((e) => e.tipo === 'ASSINATURA_PAGA')!;
		await confirmarEventos([{ eventoId: ev.id, status: 'RECUSADO', motivo: 'PLANO_INEXISTENTE' }], 3);
		expect((await estadoDaSincronizacao()).pagamentosParaResolver).toBe(1);
	});

	it('faxina: lembrete do Pix 5 dias antes, uma vez só, com link novo', async () => {
		const r = await assinar(dados);
		const link = linkDe(r);
		await sql()`UPDATE membro SET status = 'ATIVA', pago_ate = now() + interval '3 days'`;
		emails.length = 0;
		expect((await faxinaDasAssinaturas()).lembretes).toBe(1);
		expect(emails[0].subject).toBe('Pix da sua assinatura Jokenpo');
		expect(emails[0].text).toContain('/membros/conta?id=');
		expect((await faxinaDasAssinaturas()).lembretes).toBe(0);
		expect(await membroPeloLink(link.searchParams.get('id'), link.searchParams.get('t'))).toBeNull();
	});
});
