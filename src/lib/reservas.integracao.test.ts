import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as getBoardgames } from '../pages/api/pdv/boardgames';
import { applyVerifiedLoginMeta, cpfMatchesAccount, customerFromSession, identifyByCpf, requestCustomerSignup, requestEmailCompletion, signedInSubscriber } from './customer-account';
import { sql } from './db';
import { confirmarEventos, listarEventos, manutencao, receberEstoque } from './pdv/cloud';
import { hashCpf, type EnvioEstoque } from './pdv/sync';
import { cancelReservation, createReservation, listCustomerReservations, reservationOptions } from './reservations';
import { consumirLink } from './sessao-membro';

process.env.RESEND_API_KEY = 're_test';
process.env.RESEND_EMAIL_DOMAIN = 'jokenpo.cards';

const sentEmails: { to: string[]; subject: string; text: string }[] = [];
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input));
	if (url.host === 'api.resend.com') {
		sentEmails.push(JSON.parse(String(init?.body ?? '{}')));
		return new Response(JSON.stringify({ id: 'email-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
	}
	return new Response(JSON.stringify({ error: 'unexpected fetch' }), { status: 404 });
});
vi.stubGlobal('fetch', fetchMock);

const tokenFromLastEmail = () => /\/membros\/entrar\?t=([\w-]+)/.exec(sentEmails.at(-1)?.text ?? '')?.[1] ?? null;

let seq = 0;
const baseSync = (extra: Partial<EnvioEstoque> = {}): EnvioEstoque => ({
	pdvSeq: ++seq,
	completo: true,
	eventosAplicadosAte: 0,
	geradoEm: new Date().toISOString(),
	itens: [],
	pedidos: [],
	boardgames: [
		{
			id: 'bg-catan',
			slug: 'catan',
			name: 'Catan',
			category: 'grandes',
			players: '3–4 jogadores',
			tag: 'Estratégia',
			publisher: 'Devir',
			imageUrl: 'https://x.public.blob.vercel-storage.com/production/produtos/bg-catan/cover.webp',
			status: 'DISPONIVEL',
			visibleOnSite: true,
			sortOrder: 1,
		},
		{
			id: 'bg-coup',
			slug: 'coup',
			name: 'Coup',
			category: 'medios',
			players: '2–6 jogadores',
			tag: 'Blefe',
			publisher: 'Grok',
			imageUrl: 'coup.png',
			status: 'MANUTENCAO',
			visibleOnSite: true,
			sortOrder: 2,
		},
	],
	tables: [
		{ id: 'mesa-1', name: 'Mesa 1', capacity: 4, active: true },
		{ id: 'mesa-2', name: 'Mesa 2', capacity: 6, active: true },
	],
	customers: [
		{
			customerId: 'cli-no-email',
			cpfHash: hashCpf('11144477735'),
			firstName: 'Carlos',
			email: null,
			phoneLast4: '4321',
			hasPhone: true,
		},
		{
			customerId: 'cli-with-email',
			cpfHash: hashCpf('52998224725'),
			firstName: 'Bia',
			email: 'bia@exemplo.com',
			phoneLast4: '0002',
			hasPhone: true,
		},
	],
	reservations: [],
	...extra,
});

beforeEach(async () => {
	const db = sql();
	await db`TRUNCATE pdv_produto, pdv_pedido, pdv_evento, pdv_limite_ip, mp_pagamento, membro_login, membro_sessao, membro, pdv_boardgame, pdv_table, pdv_customer, site_reservation RESTART IDENTITY CASCADE`;
	await db`UPDATE pdv_sync SET pdv_seq = 0, eventos_aplicados_ate = 0, ultimo_contato_em = NULL, ultimo_estoque_em = NULL, alerta_chave = '', planos = NULL, versao_pdv = NULL`;
	seq = 0;
	sentEmails.length = 0;
	await receberEstoque(baseSync(), 4);
});

afterAll(async () => {
	vi.unstubAllGlobals();
	const db = sql();
	await db`TRUNCATE pdv_produto, pdv_pedido, pdv_evento, pdv_limite_ip, mp_pagamento, membro_login, membro_sessao, membro, pdv_boardgame, pdv_table, pdv_customer, site_reservation RESTART IDENTITY CASCADE`;
	await db`UPDATE pdv_sync SET pdv_seq = 0, eventos_aplicados_ate = 0, ultimo_contato_em = NULL, ultimo_estoque_em = NULL, alerta_chave = '', planos = NULL, versao_pdv = NULL`;
	await db.end();
});

describe('PDV boardgames shelf & Blob protection', () => {
	it('returns synced boardgames with live status and preserves boardgame Blob URLs on maintenance', async () => {
		const res = await getBoardgames({} as never);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { source: string; games: { id: string; status: string }[] };
		expect(body.source).toBe('pdv');
		expect(body.games.map((g) => `${g.id}:${g.status}`)).toEqual(['catan:DISPONIVEL', 'coup:MANUTENCAO']);

		const cleanup = await manutencao();
		expect([...cleanup.fotosEmUso]).toContain('https://x.public.blob.vercel-storage.com/production/produtos/bg-catan/cover.webp');
	});
});

describe('PDV customer login, email completion & signup', () => {
	it('links and verifies an email on an existing PDV customer missing email', async () => {
		expect(await identifyByCpf('111.444.777-35')).toEqual({ status: 'NEEDS_EMAIL', firstName: 'Carlos', hasPhone: true });
		await expect(requestEmailCompletion({ cpf: '11144477735', email: 'carlos@exemplo.com', phoneLast4: '9999' })).rejects.toThrow(/4 dígitos/);

		await requestEmailCompletion({ cpf: '11144477735', email: 'carlos@exemplo.com', phoneLast4: '4321' });
		const token = tokenFromLastEmail()!;
		expect(token).not.toBeNull();

		const consumed = await consumirLink(token);
		expect(consumed).toEqual({ email: 'carlos@exemplo.com', meta: { kind: 'LINK_EMAIL', customerId: 'cli-no-email' } });
		await applyVerifiedLoginMeta(consumed!.email, consumed!.meta);

		expect(await customerFromSession({ email: 'carlos@exemplo.com', membroId: null })).toEqual({
			id: 'cli-no-email',
			firstName: 'Carlos',
			email: 'carlos@exemplo.com',
		});

		// Subsequent stock sync with stale null email preserves the locally linked email until PDV applies the event
		await receberEstoque(baseSync(), 4);
		expect((await customerFromSession({ email: 'carlos@exemplo.com', membroId: null }))?.email).toBe('carlos@exemplo.com');

		const events = await listarEventos(0, 50, 4);
		expect(events.some((e) => e.tipo === 'CLIENTE_EMAIL_ADICIONADO')).toBe(true);
	});

	it('sends magic link directly when PDV customer already has an email', async () => {
		const res = await identifyByCpf('529.982.247-25');
		expect(res).toEqual({ status: 'LINK_SENT', maskedEmail: 'b***@e***.com' });
		expect(sentEmails).toHaveLength(1);
		expect(sentEmails[0].to).toEqual(['bia@exemplo.com']);
	});

	it('completes full signup for an unknown CPF and strips CPF/phone after PDV applies the event', async () => {
		expect(await identifyByCpf('04995679197')).toEqual({ status: 'NEW_CUSTOMER' });
		await requestCustomerSignup({ nome: 'Diego Costa', cpf: '04995679197', email: 'diego@exemplo.com', telefone: '84988887777' });

		const consumed = await consumirLink(tokenFromLastEmail()!);
		expect(consumed?.meta).toEqual({ kind: 'SIGNUP', name: 'Diego Costa', cpf: '04995679197', phone: '84988887777' });
		await applyVerifiedLoginMeta(consumed!.email, consumed!.meta);

		const customer = await customerFromSession({ email: 'diego@exemplo.com', membroId: null });
		expect(customer?.firstName).toBe('Diego');

		const [ev] = (await listarEventos(0, 50, 4)).filter((e) => e.tipo === 'CLIENTE_CADASTRADO');
		expect(ev).toBeDefined();
		await confirmarEventos([{ eventoId: ev.id, status: 'APLICADO' }], 4);
		await sql()`UPDATE pdv_evento SET aplicado_em = now() - interval '2 days' WHERE id = ${ev.id}`;
		await manutencao();

		const [cleaned] = await sql()`SELECT payload FROM pdv_evento WHERE id = ${ev.id}`;
		expect(cleaned.payload).not.toHaveProperty('cpf');
		expect(cleaned.payload).not.toHaveProperty('phone');
	});
});

describe('table and boardgame reservations', () => {
	const now = new Date('2026-11-29T15:00:00-03:00');
	const session = { email: 'bia@exemplo.com', membroId: null };

	it('creates, syncs, refuses, and cancels reservations', async () => {
		const opts = await reservationOptions();
		expect(opts.reservationsEnabled).toBe(true);
		expect(opts.tables).toHaveLength(2);

		await expect(
			createReservation(session, { date: '2026-11-30', startTime: '18:00', durationHours: 2, people: 3, boardgameId: 'bg-coup' }, now),
		).rejects.toThrow(/manutenção/);

		const created = await createReservation(
			session,
			{ date: '2026-11-30', startTime: '18:00', durationHours: 2, people: 4, tableId: 'mesa-1', boardgameId: 'bg-catan' },
			now,
		);
		expect(created.status).toBe('PENDENTE');
		expect(created.boardgameName).toBe('Catan');

		// PDV confirms reservation in stock sync
		await receberEstoque(
			baseSync({
				reservations: [
					{
						reservationId: created.id,
						customerEmail: 'bia@exemplo.com',
						tableId: 'mesa-1',
						tableName: 'Mesa 1',
						boardgameId: 'bg-catan',
						boardgameName: 'Catan',
						status: 'CONFIRMADA',
						startsAt: created.startsAt,
						endsAt: created.endsAt,
						people: 4,
						reason: null,
					},
				],
			}),
			4,
		);
		let list = await listCustomerReservations(session);
		expect(list[0].status).toBe('CONFIRMADA');

		await cancelReservation(session, created.id);
		list = await listCustomerReservations(session);
		expect(list[0].status).toBe('CANCELADA');

		const cancelEvents = (await listarEventos(0, 50, 4)).filter((e) => e.tipo === 'RESERVA_CANCELADA');
		expect(cancelEvents).toHaveLength(1);

		// Refusal by PDV marks pending reservation as RECUSADA
		const second = await createReservation(session, { date: '2026-12-01', startTime: '19:00', durationHours: 2, people: 2, boardgameId: 'bg-catan' }, now);
		const createEv = (await listarEventos(0, 50, 4)).find((e) => e.tipo === 'RESERVA_CRIADA' && e.payload.reservationId === second.id)!;
		await confirmarEventos([{ eventoId: createEv.id, status: 'RECUSADO', motivo: 'JOGO_INDISPONIVEL_NO_HORARIO' }], 4);
		list = await listCustomerReservations(session);
		expect(list.find((r) => r.id === second.id)).toMatchObject({ status: 'RECUSADA', reason: 'JOGO_INDISPONIVEL_NO_HORARIO' });
	});
});

describe('subscribing while signed in', () => {
	it('identifies the signed-in customer and only accepts the CPF of their store account', async () => {
		const db = sql();
		await db`INSERT INTO pdv_customer (id, cpf_hash, first_name, email, phone_last4, has_phone)
			VALUES ('cli-sub', ${hashCpf('39053344705')}, 'Ana', 'ana@exemplo.com', '1234', true)`;

		expect(await signedInSubscriber(null)).toBeNull();
		// a session limited to one subscription is not a signed-in account
		expect(await signedInSubscriber({ email: 'ana@exemplo.com', membroId: 'm-1' })).toBeNull();
		expect(await signedInSubscriber({ email: 'ana@exemplo.com', membroId: null })).toEqual({ email: 'ana@exemplo.com', firstName: 'Ana' });

		expect(await cpfMatchesAccount('ana@exemplo.com', '39053344705')).toBe(true);
		expect(await cpfMatchesAccount('ana@exemplo.com', '11144477735')).toBe(false);
		// no store account for this e-mail: nothing to conflict with
		expect(await cpfMatchesAccount('nova@exemplo.com', '11144477735')).toBe(true);
	});
});
