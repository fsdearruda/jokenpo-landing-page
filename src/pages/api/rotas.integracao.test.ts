import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveAccountContact } from '../../lib/customer-account';
import { abrirSessao, COOKIE_SESSAO } from '../../lib/sessao-membro';
import { POST as createMember } from './membros/index';
import { POST as activateRenewal } from './membros/renewal';
import { GET as getSession } from './membros/sessao';
import { POST as validateMember } from './membros/validar';
import { site } from '../../lib/content';
import { sql } from '../../lib/db';
import { hashCpf } from '../../lib/pdv/sync';
import { receberEstoque } from '../../lib/pdv/cloud';
import { POST as criarPedido } from './pdv/pedidos/index';
import { GET as buscarPedido } from './pdv/pedidos/[id]/index';
import { GET as manutencao } from './pdv-sync/manutencao';
import { GET as saude } from './pdv-sync/saude';

// checkout needs Mercado Pago configured (no call is made here: only orders are created)
process.env.MP_ACCESS_TOKEN = 'APP_USR-0000000000000000-teste';

// As rotas recebem um contexto do Astro; nos testes só importam request, params e clientAddress
type Ctx = Parameters<typeof criarPedido>[0];
const ctx = (request: Request, extra: Record<string, unknown> = {}) => ({ request, clientAddress: '10.1.1.1', params: {}, cookies: { get: () => undefined }, ...extra }) as unknown as Ctx;
const post = (body: unknown, tipo = 'application/json') =>
	new Request('http://localhost/api/pdv/pedidos', { method: 'POST', headers: { 'content-type': tipo }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const agendador = (path: string, auth?: string) => new Request(`http://localhost${path}`, { headers: auth ? { authorization: auth } : {} });

beforeEach(async () => {
	// A loja começa desligada no site.json; os testes de pedido ligam
	site.shop.enabled = true;
	const db = sql();
	await db`TRUNCATE pdv_produto, pdv_pedido, pdv_evento, pdv_limite_ip, mp_pagamento, membro_login, membro_sessao, membro, pdv_customer, conta_contato, site_coupon_redemption CASCADE`;
	await db`UPDATE pdv_sync SET pdv_seq = 0, eventos_aplicados_ate = 0, ultimo_contato_em = NULL, ultimo_estoque_em = NULL, alerta_chave = '', planos = NULL, site_coupons = '[]'::jsonb`;
	await receberEstoque({
		pdvSeq: 1,
		completo: true,
		eventosAplicadosAte: 0,
		geradoEm: new Date().toISOString(),
		pedidos: [],
		itens: [{ produtoId: 'p1', sku: null, nome: 'Shield', categoria: null, grupo: null, precoCentavos: 2500, disponivel: 3, noCatalogo: true, atualizadoEm: new Date().toISOString() }],
	}, 3);
});

afterAll(async () => {
	await sql().end();
});

describe('POST /api/pdv/pedidos', () => {
	it('cria o pedido e o cliente consegue acompanhar', async () => {
		const r = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Souza', telefoneContato: '(84) 9 9999-0000', emailContato: 'ana@exemplo.com' })));
		expect(r.status).toBe(200);
		expect(r.headers.get('cache-control')).toBe('no-store');
		const pedido = await r.json();
		expect(pedido).toMatchObject({ status: 'AGUARDANDO_PAGAMENTO', totalCentavos: 2500, telefoneContato: expect.stringMatching(/0000$/) });

		const lido = await buscarPedido(ctx(new Request(`http://localhost/api/pdv/pedidos/${pedido.id}`), { params: { id: pedido.id } }));
		expect(await lido.json()).toMatchObject({ id: pedido.id, pagamento: null });
	});

	it('reuses saved contact from a verified session and keeps the full phone server-side', async () => {
		const email = 'saved-checkout@example.com';
		const phone = '84999990000';
		await sql()`INSERT INTO pdv_customer (id, cpf_hash, first_name, email) VALUES ('saved-checkout', 'saved-checkout-hash', 'Ana', ${email})`;
		const session = await abrirSessao(email);
		await saveAccountContact(email, { nome: 'Ana Souza', telefone: phone });
		const cookies = { get: (name: string) => name === COOKIE_SESSAO ? { value: session.valor } : undefined };

		const request = new Request('http://localhost/api/membros/sessao');
		const guest = await getSession(ctx(request));
		expect(await guest.json()).toEqual({ cliente: null, membro: null });
		const account = await getSession(ctx(request, { cookies }));
		expect(account.headers.get('cache-control')).toBe('private, no-store');
		expect(await account.json()).toMatchObject({
			cliente: { email, contato: { nome: 'Ana Souza', telefone: '(84) •••••-0000' } },
		});

		const result = await criarPedido(ctx(post({
			itens: [{ produtoId: 'p1', quantidade: 1 }],
			emailContato: 'ignored@example.com',
		}), { cookies }));
		expect(result.status).toBe(200);
		const order = await result.json();
		expect((await sql()`SELECT conta_email, nome_contato, telefone_contato FROM pdv_pedido WHERE id = ${order.id}`)[0]).toEqual({
			conta_email: email,
			nome_contato: 'Ana Souza',
			telefone_contato: phone,
		});
	});

	it('recusa formato errado, JSON quebrado e contato inválido', async () => {
		expect((await criarPedido(ctx(post('x=1', 'application/x-www-form-urlencoded')))).status).toBe(415);
		expect((await criarPedido(ctx(post('{quebrado')))).status).toBe(400);
		const r = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'A', telefoneContato: '123' })));
		expect(r.status).toBe(400);
		expect((await r.json()).erro.codigo).toBe('CONTATO_INVALIDO');
	});

	it('responde 409 com o disponível quando falta estoque', async () => {
		const r = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 4 }], nomeContato: 'Ana Souza', telefoneContato: '84999990000', emailContato: 'ana@exemplo.com' })));
		expect(r.status).toBe(409);
		expect((await r.json()).erro).toMatchObject({ codigo: 'ESTOQUE_INSUFICIENTE', detalhes: [{ produtoId: 'p1', disponivel: 3 }] });
	});

	it('account opt-in: a bad CPF is refused before the order exists', async () => {
		const r = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Souza', telefoneContato: '84999990000', emailContato: 'ana@exemplo.com', criarConta: { cpf: '111.111.111-11' } })));
		expect(r.status).toBe(400);
		expect((await r.json()).erro.detalhes).toEqual({ campo: 'cpf' });
		expect((await sql()`SELECT count(*)::int AS n FROM pdv_pedido`)[0].n).toBe(0);
	});

	it('account opt-in: the order goes through even when the activation e-mail cannot be sent', async () => {
		const r = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Souza', telefoneContato: '84999990000', emailContato: 'ana@exemplo.com', criarConta: { cpf: '529.982.247-25' } })));
		expect(r.status).toBe(200);
		const pedido = await r.json();
		// no Resend key in tests: the e-mail fails, the order stands and is linked to the e-mail
		expect(pedido).toMatchObject({ status: 'AGUARDANDO_PAGAMENTO', conta: 'FALHOU' });
		expect((await sql()`SELECT conta_email FROM pdv_pedido WHERE id = ${pedido.id}`)[0].conta_email).toBe('ana@exemplo.com');
	});

	it('recusa pedido com a loja desligada no CMS', async () => {
		site.shop.enabled = false;
		const r = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Souza', telefoneContato: '84999990000', emailContato: 'ana@exemplo.com' })));
		expect(r.status).toBe(503);
		expect((await r.json()).erro.codigo).toBe('LOJA_OFFLINE');
	});
});

describe('rotas do Vercel Schedules', () => {
	it('exigem o CRON_SECRET', async () => {
		expect((await manutencao(ctx(agendador('/api/pdv-sync/manutencao')))).status).toBe(401);
		expect((await manutencao(ctx(agendador('/api/pdv-sync/manutencao', 'Bearer errado')))).status).toBe(401);
		expect((await saude(ctx(agendador('/api/pdv-sync/saude')))).status).toBe(401);
	});

	it('faxina roda com o segredo', async () => {
		const r = await manutencao(ctx(agendador('/api/pdv-sync/manutencao', `Bearer ${process.env.CRON_SECRET}`)));
		expect(r.status).toBe(200);
		expect(await r.json()).toMatchObject({ ok: true, fotosApagadas: 0 });
	});

	it('saúde em dia não manda e-mail', async () => {
		const r = await saude(ctx(agendador('/api/pdv-sync/saude', `Bearer ${process.env.CRON_SECRET}`)));
		expect(await r.json()).toMatchObject({ ok: true, problemas: [], emailEnviado: false });
	});
});

describe('coupons routes', () => {
	const cpf = '52998224725';
	const email = 'coupon-user@example.com';
	const plans = [{ nivel: 2, nome: 'JokenPlus', precoCentavos: 12000, inscricoes: 8, consumacaoCentavos: 1500, descontoBp: 0 }];
	const jsonPost = (url: string, body: unknown) =>
		new Request(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

	beforeEach(async () => {
		await receberEstoque({
			pdvSeq: 2,
			completo: true,
			eventosAplicadosAte: 0,
			geradoEm: new Date().toISOString(),
			pedidos: [],
			itens: [{ produtoId: 'p1', sku: null, nome: 'Shield', categoria: null, grupo: null, precoCentavos: 2500, disponivel: 5, noCatalogo: true, atualizadoEm: new Date().toISOString() }],
			loja: { acrescimoCartaoBp: 0, descontoPixBp: 500, planos: plans, coupons: [{ code: 'WELCOME10', discountBp: 1000 }] },
		}, 6);
		await sql()`INSERT INTO pdv_customer (id, cpf_hash, first_name, email) VALUES ('cust-coupon', ${hashCpf(cpf)}, 'Bia', ${email})`;
		await saveAccountContact(email, { nome: 'Bia Lima', telefone: '84999990002' });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('POST /api/pdv/pedidos enforces signed-in customer with CPF, ignores blank coupon, and blocks duplicate use', async () => {
		const guestCoupon = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Bia Lima', telefoneContato: '84999990002', emailContato: email, coupon: 'WELCOME10' })));
		expect(guestCoupon.status).toBe(409);
		expect(await guestCoupon.json()).toMatchObject({ erro: { detalhes: { campo: 'coupon' } } });

		// Whitespace-only coupon is ignored even for guests (different phone/IP so it does not count toward the duplicate-order test limits)
		const blankCoupon = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], nomeContato: 'Ana Guest', telefoneContato: '84999990001', emailContato: 'ana-guest@example.com', coupon: '   ' }), { clientAddress: '10.1.1.2' }));
		expect(blankCoupon.status).toBe(200);
		expect(await blankCoupon.json()).toMatchObject({ totalCentavos: 2500, couponBp: null });

		const session = await abrirSessao(email);
		const cookies = { get: (name: string) => (name === COOKIE_SESSAO ? { value: session.valor } : undefined) };
		const signedInOrder = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], coupon: ' welcome10 ' }), { cookies }));
		expect(signedInOrder.status).toBe(200);
		expect(await signedInOrder.json()).toMatchObject({ totalCentavos: 2250, totalPixCentavos: 2137, couponBp: 1000 });

		// Second order with the same coupon is rejected while the first order is open
		const duplicateOrder = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], coupon: 'WELCOME10' }), { cookies }));
		expect(duplicateOrder.status).toBe(409);
		expect(await duplicateOrder.json()).toMatchObject({ erro: { detalhes: { campo: 'coupon' } } });
	});

	it('POST /api/membros/validar checks coupon rules, signed-in CPF, and returns discounted first month', async () => {
		const baseBody = { nivel: 2, nome: 'Bia Lima', cpf, email, telefone: '84999990002', aceite: true };

		// Guest rejected for coupon
		const guestRes = await validateMember(ctx(jsonPost('/api/membros/validar', { ...baseBody, coupon: 'WELCOME10' })));
		expect(guestRes.status).toBe(409);
		expect(await guestRes.json()).toMatchObject({ erro: { detalhes: { campo: 'coupon' } } });

		const session = await abrirSessao(email);
		const cookies = { get: (name: string) => (name === COOKIE_SESSAO ? { value: session.valor } : undefined) };

		// Mismatched CPF rejected
		const wrongCpf = await validateMember(ctx(jsonPost('/api/membros/validar', { ...baseBody, cpf: '11144477735', coupon: 'WELCOME10' }), { cookies }));
		expect(wrongCpf.status).toBe(400);

		// Invalid coupon rejected
		const badCoupon = await validateMember(ctx(jsonPost('/api/membros/validar', { ...baseBody, coupon: 'NOPE' }), { cookies }));
		expect(badCoupon.status).toBe(409);
		expect(await badCoupon.json()).toMatchObject({ erro: { detalhes: { campo: 'coupon' } } });

		// Valid coupon returns discounted first month
		const validRes = await validateMember(ctx(jsonPost('/api/membros/validar', { ...baseBody, coupon: ' welcome10 ' }), { cookies }));
		expect(validRes.status).toBe(200);
		expect(await validRes.json()).toEqual({ ok: true, firstMonthCents: 10800, discountBp: 1000 });
	});

	it('POST /api/membros and POST /api/membros/renewal complete discounted card signup and scheduled renewal', async () => {
		const preapprovalCalls: Record<string, unknown>[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = new URL(String(input));
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
			if (url.pathname === '/v1/orders') {
				return respond({
					id: 'ORD-ROUTE-1', status: 'processed', status_detail: 'accredited',
					external_reference: body.external_reference, total_amount: body.total_amount, total_paid_amount: body.total_amount,
					transactions: { payments: [{ id: 'PAY-ROUTE-1', status: 'processed', payment_method: body.transactions.payments[0].payment_method }] },
				}, 201);
			}
			if (url.pathname === '/preapproval') {
				preapprovalCalls.push(body);
				if (body.card_token_id !== 'tok-ok') return respond({ message: 'Card rejected', status: 400 }, 400);
				return respond({ id: 'PRE-ROUTE-1', status: 'authorized', external_reference: body.external_reference }, 201);
			}
			return respond({}, 404);
		});

		const session = await abrirSessao(email);
		const cookies = { get: (name: string) => (name === COOKIE_SESSAO ? { value: session.valor } : undefined), set: vi.fn() };
		const signupPayload = { nivel: 2, forma: 'CARTAO', cpf, aceite: true, checkout: true, coupon: 'WELCOME10' };

		// Missing firstPayment card data rejected
		const missingCard = await createMember(ctx(jsonPost('/api/membros', signupPayload), { cookies }));
		expect(missingCard.status).toBe(409);

		// Successful discounted card signup
		const cardBrick = { selectedPaymentMethod: 'credit_card', formData: { token: 'tok-ok', payment_method_id: 'master', installments: 1 } };
		const created = await createMember(ctx(jsonPost('/api/membros', { ...signupPayload, cartao: { token: 'tok-ok' }, firstPayment: cardBrick }), { cookies }));
		expect(created.status).toBe(200);
		expect(await created.json()).toMatchObject({ redirecionar: expect.stringContaining('/conta?pago=cartao-cupom') });

		// Reusing the redeemed coupon on a shop order is rejected (409)
		const shopReuse = await criarPedido(ctx(post({ itens: [{ produtoId: 'p1', quantidade: 1 }], coupon: 'WELCOME10' }), { cookies }));
		expect(shopReuse.status).toBe(409);

		// Missing token on renewal route returns 400
		const badRenewal = await activateRenewal(ctx(jsonPost('/api/membros/renewal', {}), { cookies }));
		expect(badRenewal.status).toBe(400);

		// Refused card on renewal route returns 402
		const refusedRenewal = await activateRenewal(ctx(jsonPost('/api/membros/renewal', { cartao: { token: 'tok-bad' } }), { cookies }));
		expect(refusedRenewal.status).toBe(402);

		// Valid card activates scheduled renewal at full plan price (120)
		const okRenewal = await activateRenewal(ctx(jsonPost('/api/membros/renewal', { cartao: { token: 'tok-ok' } }), { cookies }));
		expect(okRenewal.status).toBe(200);
		expect(await okRenewal.json()).toEqual({ redirecionar: '/conta?pago=renovacao' });
		expect(preapprovalCalls.at(-1)).toMatchObject({
			card_token_id: 'tok-ok',
			status: 'authorized',
			auto_recurring: { transaction_amount: 120, start_date: expect.any(String) },
		});

		// Reusing the coupon even after cancelling the subscription is rejected by /api/membros/validar (409)
		await sql()`UPDATE membro SET status = 'CANCELADA'`;
		const cancelledRenewal = await activateRenewal(ctx(jsonPost('/api/membros/renewal', { cartao: { token: 'tok-ok' } }), { cookies }));
		expect(cancelledRenewal.status).toBe(409);
		const reused = await validateMember(ctx(jsonPost('/api/membros/validar', { nivel: 2, cpf, aceite: true, coupon: 'WELCOME10' }), { cookies }));
		expect(reused.status).toBe(409);
	});
});
