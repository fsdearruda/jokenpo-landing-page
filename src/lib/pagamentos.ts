/**
 * Pagamento online pelo Mercado Pago: Pix dos pedidos e mensalidades de membro (Pix mensal ou cartão recorrente).
 * Visão geral em docs/plano-api-pdv.md ("Pagamento online e assinaturas").
 *
 * Regras:
 * - O site nunca confia no aviso (webhook) nem no navegador: sempre consulta o Mercado Pago antes de aprovar.
 * - Pagamento aprovado vira evento para o PC da loja (PAGAMENTO_APROVADO ou ASSINATURA_PAGA), que fecha a venda.
 * - Se a loja recusar o pagamento de um pedido (já pago, cancelado, valor errado), o site devolve o dinheiro.
 */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { sql } from './db';
import { novoPagoAte, somarUmMes } from './membros';
import { SITE_URL } from './site-url';
import {
	buscarAssinatura,
	buscarCobranca,
	buscarOrder,
	buscarPagamento,
	cancelarOrder,
	criarCartao,
	criarPix,
	criarPreferencia,
	ErroMercadoPago,
	estornarOrder,
	estornarPagamento,
	mercadoPagoConfigurado,
} from './mp/cliente';
import { metodoDoTipo, motivoRecusa, orderEncerrada, orderPaga, type OrderMp } from './mp/regras';
import { enfileirarPedido, MOTIVO_NAO_PAGO } from './pdv/cloud';
import { expirouSemPagamento } from './pdv/estoque';
import { MINUTOS_PARA_PAGAR, PdvError } from './pdv/types';

type Tx = postgres.Sql | postgres.TransactionSql;

/** O Pix vale 30 min (o mínimo do Mercado Pago); o site só oferece pagar com 35 min de folga no prazo da loja. */
export const MINUTOS_PIX = 30;

export type Metodo = 'PIX' | 'CREDITO' | 'DEBITO';

export type PixPublico = {
	status: 'PENDENTE' | 'APROVADO' | 'EXPIRADO' | 'ESTORNAR' | 'ESTORNADO';
	metodo: Metodo;
	valorCentavos: number;
	qrCode: string | null;
	qrCodeBase64: string | null;
	ticketUrl: string | null;
	expiraEm: string | null;
};

type LinhaPagamento = {
	id: string;
	tipo: 'PEDIDO' | 'ASSINATURA';
	pedido_id: string | null;
	membro_id: string | null;
	mp_order_id: string | null;
	mp_pagamento_id: string | null;
	valor_centavos: number;
	metodo: Metodo;
	status: PixPublico['status'];
	qr_code: string | null;
	qr_code_base64: string | null;
	ticket_url: string | null;
	expira_em: Date | null;
	aprovado_em: Date | null;
	consultado_em: Date | null;
	criado_em: Date;
};

const publico = (p: LinhaPagamento): PixPublico => ({
	status: p.status,
	metodo: p.metodo,
	valorCentavos: p.valor_centavos,
	qrCode: p.status === 'PENDENTE' ? p.qr_code : null,
	qrCodeBase64: p.status === 'PENDENTE' ? p.qr_code_base64 : null,
	ticketUrl: p.status === 'PENDENTE' ? p.ticket_url : null,
	expiraEm: p.expira_em?.toISOString() ?? null,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Alvo = { pedidoId?: string; membroId?: string };

/** Grava a cobrança Pix criada no Mercado Pago. */
async function gravarPix(tx: Tx, order: OrderMp, alvo: Alvo, valorCentavos: number) {
	const expira = order.pagamento?.expiraEm ? new Date(order.pagamento.expiraEm) : new Date(Date.now() + MINUTOS_PIX * 60_000);
	const [linha] = await tx<LinhaPagamento[]>`
		INSERT INTO mp_pagamento (id, tipo, pedido_id, membro_id, mp_order_id, valor_centavos, metodo, status, qr_code, qr_code_base64, ticket_url, expira_em)
		VALUES (${randomUUID()}, ${alvo.pedidoId ? 'PEDIDO' : 'ASSINATURA'}, ${alvo.pedidoId ?? null}, ${alvo.membroId ?? null}, ${order.id}, ${valorCentavos}, 'PIX', 'PENDENTE',
			${order.pagamento?.qrCode ?? null}, ${order.pagamento?.qrCodeBase64 ?? null}, ${order.pagamento?.ticketUrl ?? null}, ${expira})
		RETURNING *`;
	return linha;
}

/** Último Pix ainda pagável (com 2 min de folga), para não gerar outro a cada clique. */
async function pixAberto(tx: Tx, alvo: { pedidoId?: string; membroId?: string }) {
	const [p] = alvo.pedidoId
		? await tx<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE pedido_id = ${alvo.pedidoId} AND status = 'PENDENTE' AND expira_em > now() + interval '2 minutes' ORDER BY criado_em DESC LIMIT 1`
		: await tx<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE membro_id = ${alvo.membroId!} AND status = 'PENDENTE' AND expira_em > now() + interval '2 minutes' ORDER BY criado_em DESC LIMIT 1`;
	return p ?? null;
}

/**
 * Cancels still-pending Pix charges at Mercado Pago before creating another one (or when cancelling the subscription).
 * Runs outside any transaction because it calls the network. If a cancel fails, the order is checked: if it was paid,
 * it gets approved here and the function returns true (the caller must not create another Pix).
 */
export async function cancelarPixAntigos(alvo: Alvo): Promise<boolean> {
	const db = sql();
	const antigos = alvo.pedidoId
		? await db<{ id: string; mp_order_id: string }[]>`SELECT id, mp_order_id FROM mp_pagamento WHERE pedido_id = ${alvo.pedidoId} AND status = 'PENDENTE' AND mp_order_id IS NOT NULL`
		: await db<{ id: string; mp_order_id: string }[]>`SELECT id, mp_order_id FROM mp_pagamento WHERE membro_id = ${alvo.membroId!} AND status = 'PENDENTE' AND mp_order_id IS NOT NULL`;
	let pago = false;
	for (const a of antigos) {
		try {
			await cancelarOrder(a.mp_order_id);
			await db`UPDATE mp_pagamento SET status = 'EXPIRADO', atualizado_em = now() WHERE id = ${a.id} AND status = 'PENDENTE'`;
		} catch (error) {
			console.error('[pagamentos] não deu para cancelar o Pix antigo', a.mp_order_id, error instanceof Error ? error.message : error);
			// already paid or expired at Mercado Pago: check now (reconciliation checks again later)
			try {
				if ((await processarOrder(await buscarOrder(a.mp_order_id))) === 'APROVADO') pago = true;
			} catch {
				/* left for reconciliation */
			}
		}
	}
	return pago;
}

/**
 * Creates a new Pix: returns the open one if any; cancels old ones (if one was already paid, returns its state);
 * creates it at Mercado Pago outside any transaction (one DB connection per function) and saves it in a short
 * transaction. `conferir` runs inside it with the order or member row locked (e.g. the subscription was cancelled
 * meanwhile).
 */
export async function novoPix(alvo: Alvo, a: { valorCentavos: number; email: string; descricao: string; conferir: (tx: Tx) => Promise<void> }): Promise<PixPublico> {
	const db = sql();
	const aberto = await pixAberto(db, alvo);
	if (aberto) return publico(aberto);
	if (await cancelarPixAntigos(alvo)) return (await estadoDoPix(alvo))!;
	const order = await criarPix({
		ref: alvo.pedidoId ? { tipo: 'PEDIDO', id: alvo.pedidoId } : { tipo: 'ASSINATURA', id: alvo.membroId! },
		valorCentavos: a.valorCentavos,
		email: a.email,
		descricao: a.descricao,
		minutos: MINUTOS_PIX,
	});
	let sobrou: string | null = null;
	try {
		return await db.begin(async (tx) => {
			if (alvo.pedidoId) await tx`SELECT id FROM pdv_pedido WHERE id = ${alvo.pedidoId} FOR UPDATE`;
			else await tx`SELECT id FROM membro WHERE id = ${alvo.membroId!} FOR UPDATE`;
			await a.conferir(tx);
			// two clicks at once: the other one already saved an open Pix; keep that one
			const outro = await pixAberto(tx, alvo);
			if (outro) {
				sobrou = order.id;
				return publico(outro);
			}
			return publico(await gravarPix(tx, order, alvo, a.valorCentavos));
		});
	} catch (error) {
		sobrou = order.id;
		throw error;
	} finally {
		if (sobrou) await cancelarOrder(sobrou).catch(() => {}); // order created but not used
	}
}

/**
 * Overdue pending Pix: asks Mercado Pago before giving up on it. Covers a lost webhook after the customer left the
 * page: paid becomes approved, expired becomes expired. Runs in the daily cleanup and the hourly health check.
 */
export async function conciliarPixVencidos(limite = 30) {
	if (!mercadoPagoConfigurado()) return { conferidos: 0, aprovados: 0 };
	const pendentes = await sql()<{ mp_order_id: string }[]>`
		SELECT mp_order_id FROM mp_pagamento
		WHERE status = 'PENDENTE' AND mp_order_id IS NOT NULL
			AND (expira_em < now() - interval '5 minutes' OR (expira_em IS NULL AND criado_em < now() - interval '5 minutes'))
		ORDER BY coalesce(expira_em, criado_em) LIMIT ${limite}`;
	let aprovados = 0;
	for (const p of pendentes) {
		try {
			if ((await processarOrder(await buscarOrder(p.mp_order_id))) === 'APROVADO') aprovados++;
		} catch (error) {
			console.error('[pagamentos] conciliação falhou', p.mp_order_id, error instanceof Error ? error.message : error);
		}
	}
	return { conferidos: pendentes.length, aprovados };
}

/**
 * Charges the discounted first month of a card membership as a single Orders API card payment, separate from the
 * full-price recurring preapproval authorized afterwards.
 */
export async function chargeFirstMembershipCard(
	memberId: string,
	email: string,
	amountCents: number,
	planName: string,
	card: Exclude<DadosPagamento, { meio: 'pix' }>,
): Promise<'APROVADO' | 'PENDENTE'> {
	if (!mercadoPagoConfigurado()) throw new PdvError('STATUS_INVALIDO', 'A assinatura pelo site está pausada. Assine no balcão da loja.', 503);
	let order: OrderMp;
	try {
		order = await criarCartao({
			ref: { tipo: 'ASSINATURA', id: memberId },
			valorCentavos: amountCents,
			email,
			descricao: `Jokenpo · ${planName} (1º mês)`,
			cartao: { metodoId: card.metodoId, tipo: card.meio, token: card.token, parcelas: 1 },
			identificacao: card.identificacao,
		});
	} catch (error) {
		if (error instanceof ErroMercadoPago && error.status >= 400 && error.status < 500) {
			console.error('[pagamentos] first-month membership card refused on creation', error.message);
			throw new PdvError('PAGAMENTO_RECUSADO', motivoRecusa(error.message), 402);
		}
		throw error;
	}
	if (orderEncerrada(order)) {
		throw new PdvError('PAGAMENTO_RECUSADO', motivoRecusa(`${order.statusDetail} ${order.pagamento?.status ?? ''}`), 402);
	}
	const db = sql();
	await db`
		INSERT INTO mp_pagamento (id, tipo, membro_id, mp_order_id, valor_centavos, metodo, parcelas, status)
		VALUES (${randomUUID()}, 'ASSINATURA', ${memberId}, ${order.id}, ${amountCents}, 'CREDITO', 1, 'PENDENTE')
		ON CONFLICT (mp_order_id) DO NOTHING`;
	const result = await processarOrder(order);
	if (result === 'ESTORNAR') {
		await estornarPendentes().catch(() => null);
		throw new PdvError('STATUS_INVALIDO', 'Não foi possível concluir o pagamento. O valor cobrado foi estornado.', 409);
	}
	return result === 'APROVADO' ? 'APROVADO' : 'PENDENTE';
}

/** Polls Mercado Pago for an in-review first-month membership card charge when enough time has elapsed. */
export async function reconcilePendingMembershipCard(memberId: string): Promise<void> {
	if (!mercadoPagoConfigurado()) return;
	const db = sql();
	const [payment] = await db<LinhaPagamento[]>`
		SELECT * FROM mp_pagamento
		WHERE membro_id = ${memberId} AND metodo <> 'PIX' AND status = 'PENDENTE' AND mp_order_id IS NOT NULL
		ORDER BY criado_em DESC LIMIT 1`;
	if (!payment?.mp_order_id) return;
	if (payment.consultado_em && Date.now() - payment.consultado_em.getTime() <= 20_000) return;
	await db`UPDATE mp_pagamento SET consultado_em = now() WHERE id = ${payment.id}`;
	try {
		if ((await processarOrder(await buscarOrder(payment.mp_order_id))) === 'ESTORNAR') {
			await estornarPendentes().catch(() => null);
		}
	} catch (error) {
		console.error('[pagamentos] pending membership card check failed', error instanceof Error ? error.message : error);
	}
}

// ─── Checkout (pay-first) ───────────────────────────────

type LinhaCheckout = {
	id: string;
	numero: number;
	status: string;
	motivo: string | null;
	total_centavos: number;
	total_pix_centavos: number | null;
	email_contato: string | null;
	criado_em: Date;
};
const lerCheckout = (db: Tx, id: string) => db<LinhaCheckout[]>`
	SELECT id, numero, status, motivo, total_centavos, total_pix_centavos, email_contato, criado_em FROM pdv_pedido WHERE id = ${id}`;

/** Can the checkout order still be paid? If not, throws the reason for the customer. */
function conferirCheckout(p: LinhaCheckout | undefined): asserts p is LinhaCheckout {
	if (!p) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
	if (p.status === 'PAGO' || p.status === 'ENTREGUE') throw new PdvError('STATUS_INVALIDO', 'Este pedido já foi pago.', 409);
	if (p.status !== 'AGUARDANDO_PAGAMENTO' || expirouSemPagamento('AGUARDANDO_PAGAMENTO', p.criado_em, MINUTOS_PARA_PAGAR)) {
		throw new PdvError('STATUS_INVALIDO', 'O tempo para pagar acabou. Volte à loja e faça um novo pedido.', 409);
	}
}

/** What the Payment Brick sends (its `formData`, checked here: the browser is never trusted on the amount). */
export type DadosPagamento =
	| { meio: 'pix' }
	| { meio: 'credit_card' | 'debit_card'; token: string; metodoId: string; parcelas: number; identificacao?: { type: string; number: string } };

export function lerDadosPagamento(body: unknown): DadosPagamento | null {
	if (typeof body !== 'object' || body === null) return null;
	const b = body as Record<string, unknown>;
	const form = typeof b.formData === 'object' && b.formData !== null ? (b.formData as Record<string, unknown>) : {};
	const meio = b.selectedPaymentMethod;
	if (meio === 'bank_transfer' || form.payment_method_id === 'pix') return { meio: 'pix' };
	if (meio !== 'credit_card' && meio !== 'debit_card') return null;
	const token = typeof form.token === 'string' && /^[\w-]{4,128}$/.test(form.token) ? form.token : null;
	const metodoId = typeof form.payment_method_id === 'string' && /^[a-z_]{2,30}$/.test(form.payment_method_id) ? form.payment_method_id : null;
	const parcelas = meio === 'debit_card' ? 1 : Number(form.installments ?? 1);
	if (!token || !metodoId || !Number.isInteger(parcelas) || parcelas < 1 || parcelas > 12) return null;
	const payer = typeof form.payer === 'object' && form.payer !== null ? (form.payer as Record<string, unknown>) : {};
	const id = typeof payer.identification === 'object' && payer.identification !== null ? (payer.identification as Record<string, unknown>) : null;
	const identificacao =
		id && typeof id.type === 'string' && typeof id.number === 'string' && /^[A-Z]{2,5}$/.test(id.type) && /^\d{11,14}$/.test(id.number.replace(/\D/g, ''))
			? { type: id.type, number: id.number.replace(/\D/g, '') }
			: undefined;
	return { meio, token, metodoId, parcelas, identificacao };
}

export type ResultadoPagamento = { status: 'APROVADO' | 'PENDENTE' | 'RECUSADO'; mensagem?: string; pagamento: PixPublico | null };

/**
 * Pays a checkout order: Pix (Pix price, QR code to scan) or card (full price, answered right away). The amount
 * always comes from the order. An approved payment queues the order and the payment for the store PC.
 */
export async function pagarPedido(pedidoId: string, d: DadosPagamento): Promise<ResultadoPagamento> {
	if (!mercadoPagoConfigurado()) throw new PdvError('STATUS_INVALIDO', 'O pagamento pelo site está pausado. Envie seu pedido pelo WhatsApp.', 503);
	if (!UUID.test(pedidoId)) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
	const db = sql();
	const [p] = await lerCheckout(db, pedidoId);
	conferirCheckout(p);
	const email = p.email_contato ?? '';
	const descricao = `Jokenpo · pedido #${p.numero}`;

	if (d.meio === 'pix') {
		const pix = await novoPix(
			{ pedidoId },
			{
				valorCentavos: p.total_pix_centavos ?? p.total_centavos,
				email,
				descricao,
				conferir: async (tx) => conferirCheckout((await lerCheckout(tx, pedidoId))[0]),
			},
		);
		return { status: pix.status === 'APROVADO' ? 'APROVADO' : 'PENDENTE', pagamento: pix };
	}

	// switching from Pix to card: cancel the open Pix first (if it was paid meanwhile, that one counts)
	if (await cancelarPixAntigos({ pedidoId })) return { status: 'APROVADO', pagamento: await estadoDoPagamento(pedidoId) };
	const [emAnalise] = await db<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE pedido_id = ${pedidoId} AND status = 'PENDENTE' AND metodo <> 'PIX' LIMIT 1`;
	if (emAnalise) return { status: 'PENDENTE', pagamento: publico(emAnalise) };

	let order: OrderMp;
	try {
		order = await criarCartao({
			ref: { tipo: 'PEDIDO', id: pedidoId },
			valorCentavos: p.total_centavos,
			email,
			descricao,
			cartao: { metodoId: d.metodoId, tipo: d.meio, token: d.token, parcelas: d.parcelas },
			identificacao: d.identificacao,
		});
	} catch (error) {
		// 4xx: Mercado Pago refused the data (bad token, invalid card): nothing was charged
		if (error instanceof ErroMercadoPago && error.status >= 400 && error.status < 500) {
			console.error('[pagamentos] cartão recusado na criação', error.message);
			return { status: 'RECUSADO', mensagem: motivoRecusa(error.message), pagamento: null };
		}
		throw error;
	}
	if (orderEncerrada(order)) return { status: 'RECUSADO', mensagem: motivoRecusa(`${order.statusDetail} ${order.pagamento?.status ?? ''}`), pagamento: null };

	const metodo: Metodo = d.meio === 'credit_card' ? 'CREDITO' : 'DEBITO';
	await db`
		INSERT INTO mp_pagamento (id, tipo, pedido_id, mp_order_id, valor_centavos, metodo, parcelas, status)
		VALUES (${randomUUID()}, 'PEDIDO', ${pedidoId}, ${order.id}, ${p.total_centavos}, ${metodo}, ${d.meio === 'credit_card' ? d.parcelas : null}, 'PENDENTE')
		ON CONFLICT (mp_order_id) DO NOTHING`;
	const r = await processarOrder(order);
	if (r === 'ESTORNAR') await estornarPendentes().catch(() => null);
	const pagamento = await estadoDoPagamento(pedidoId, false);
	if (r === 'APROVADO') return { status: 'APROVADO', pagamento };
	if (r === 'ESTORNAR') return { status: 'RECUSADO', mensagem: 'O pedido já havia sido encerrado. O valor cobrado no cartão foi estornado.', pagamento };
	return { status: 'PENDENTE', pagamento };
}

/**
 * Checkout Pro preference for the Payment Brick's "Mercado Pago" option (balance or saved cards). Full price, like
 * the card. Valid until the order stops holding the units.
 */
export async function carteiraDoPedido(pedidoId: string): Promise<{ preferenciaId: string }> {
	if (!mercadoPagoConfigurado()) throw new PdvError('STATUS_INVALIDO', 'O pagamento pelo site está pausado. Envie seu pedido pelo WhatsApp.', 503);
	if (!UUID.test(pedidoId)) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
	const [p] = await lerCheckout(sql(), pedidoId);
	conferirCheckout(p);
	const preferenciaId = await criarPreferencia({
		ref: { tipo: 'PEDIDO', id: pedidoId },
		valorCentavos: p.total_centavos,
		email: p.email_contato ?? '',
		titulo: `Jokenpo · pedido #${p.numero}`,
		voltarPara: `${SITE_URL}/loja/pedido?id=${pedidoId}`,
		expiraEm: new Date(p.criado_em.getTime() + MINUTOS_PARA_PAGAR * 60_000),
	});
	return { preferenciaId };
}

/**
 * `payment` notification: only Checkout Pro payments of a site order (Mercado Pago balance in the checkout, marked
 * `metadata.canal = 'carteira'`). Pix and cards of the checkout go through the Orders API (`order` notification).
 */
export async function processarPagamentoMp(id: string): Promise<'APROVADO' | 'PENDENTE' | 'IGNORADO' | 'REPETIDO' | 'ESTORNAR'> {
	if (!/^\d{1,20}$/.test(id)) return 'IGNORADO';
	const pg = await buscarPagamento(id);
	if (pg.canal !== 'carteira' || pg.referencia?.tipo !== 'PEDIDO') return 'IGNORADO';
	if (pg.status !== 'approved') return 'PENDENTE';
	const pedidoId = pg.referencia.id;
	return sql().begin(async (tx) => {
		const [ped] = await tx<{ total_centavos: number }[]>`SELECT total_centavos FROM pdv_pedido WHERE id = ${pedidoId} FOR UPDATE`;
		if (!ped) return 'IGNORADO';
		const [linha] = await tx<LinhaPagamento[]>`
			INSERT INTO mp_pagamento (id, tipo, pedido_id, mp_pagamento_id, valor_centavos, metodo, status)
			VALUES (${randomUUID()}, 'PEDIDO', ${pedidoId}, ${pg.id}, ${ped.total_centavos}, ${metodoDoTipo(pg.tipo)}, 'PENDENTE')
			ON CONFLICT (mp_pagamento_id) DO NOTHING
			RETURNING *`;
		if (!linha) return 'REPETIDO';
		if ((pg.valorCentavos ?? 0) < ped.total_centavos) {
			await tx`UPDATE mp_pagamento SET status = 'ESTORNAR', motivo = ${`Valor pago (${pg.valorCentavos}) menor que o pedido`}, atualizado_em = now() WHERE id = ${linha.id}`;
			return 'ESTORNAR';
		}
		return (await aprovar(tx, linha, pg.id, pg.aprovadoEm ? new Date(pg.aprovadoEm) : new Date())) ? 'APROVADO' : 'ESTORNAR';
	});
}

/** Latest payment of an order (the order page polls it while a Pix is open or a card is in review). */
export const estadoDoPagamento = (pedidoId: string, consultar = true) => estadoDoPix({ pedidoId }, consultar);

/**
 * Situação do Pix de um pedido (a sacola consulta enquanto mostra o QR). Se faz mais de 20 s que ninguém consultou
 * o Mercado Pago, consulta agora: assim um aviso (webhook) perdido não deixa o cliente esperando.
 */
export async function estadoDoPix(alvo: { pedidoId?: string; membroId?: string }, consultar = true): Promise<PixPublico | null> {
	const db = sql();
	// orders: the latest payment of any method (an approved one wins over a newer expired Pix); members: Pix only
	const [p] = alvo.pedidoId
		? await db<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE pedido_id = ${alvo.pedidoId} ORDER BY (status = 'APROVADO') DESC, criado_em DESC LIMIT 1`
		: await db<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE membro_id = ${alvo.membroId!} AND metodo = 'PIX' ORDER BY criado_em DESC LIMIT 1`;
	if (!p) return null;
	if (consultar && p.status === 'PENDENTE' && p.mp_order_id && (!p.consultado_em || Date.now() - p.consultado_em.getTime() > 20_000) && mercadoPagoConfigurado()) {
		await db`UPDATE mp_pagamento SET consultado_em = now() WHERE id = ${p.id}`;
		try {
			if ((await processarOrder(await buscarOrder(p.mp_order_id))) === 'ESTORNAR') await estornarPendentes().catch(() => null);
			const [atual] = await db<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE id = ${p.id}`;
			return publico(atual);
		} catch (error) {
			console.error('[pagamentos] consulta ao Mercado Pago falhou', error instanceof Error ? error.message : error);
		}
	}
	return publico(p);
}

// ─── Aprovação ──────────────────────────────────────────

/**
 * Order do Mercado Pago (aviso ou consulta): paga → aprova e manda para o PDV; encerrada → expira. Order que não
 * é do site (ex.: cobrança da maquininha do PDV, que usa a mesma conta) é ignorada.
 */
export async function processarOrder(order: OrderMp): Promise<'APROVADO' | 'EXPIRADO' | 'PENDENTE' | 'IGNORADO' | 'ESTORNAR'> {
	return sql().begin(async (tx) => {
		const [p] = await tx<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE mp_order_id = ${order.id} FOR UPDATE`;
		if (!p) return 'IGNORADO';
		await tx`UPDATE mp_pagamento SET consultado_em = now() WHERE id = ${p.id}`;
		if (orderPaga(order)) {
			// Pix pago bem na hora em que expirou também vale: o dinheiro entrou
			if (p.status !== 'PENDENTE' && p.status !== 'EXPIRADO') return 'APROVADO';
			const pagamentoId = order.pagamento?.id || order.id;
			if ((order.totalCentavos ?? 0) < p.valor_centavos) {
				await tx`UPDATE mp_pagamento SET status = 'ESTORNAR', mp_pagamento_id = ${pagamentoId}, motivo = ${`Valor pago (${order.totalCentavos}) menor que o cobrado`}, atualizado_em = now() WHERE id = ${p.id}`;
				return 'ESTORNAR';
			}
			return (await aprovar(tx, p, pagamentoId, new Date())) ? 'APROVADO' : 'ESTORNAR';
		}
		if (orderEncerrada(order) && p.status === 'PENDENTE') {
			await tx`UPDATE mp_pagamento SET status = 'EXPIRADO', atualizado_em = now() WHERE id = ${p.id}`;
			if (p.tipo === 'ASSINATURA' && p.metodo !== 'PIX' && p.membro_id) {
				await tx`
					UPDATE membro SET status = 'CANCELADA', initial_card_pending = false, atualizado_em = now()
					WHERE id = ${p.membro_id} AND status = 'PENDENTE'`;
			}
			return 'EXPIRADO';
		}
		return p.status === 'APROVADO' ? 'APROVADO' : 'PENDENTE';
	});
}

/** false = not approved (monthly fee for a cancelled subscription): the payment is left to refund. */
async function aprovar(tx: Tx, p: LinhaPagamento, pagamentoId: string, pagoEm: Date): Promise<boolean> {
	if (p.tipo === 'PEDIDO') {
		const [ped] = await tx<{ status: string; motivo: string | null; coupon_bp: number | null }[]>`SELECT status, motivo, coupon_bp FROM pdv_pedido WHERE id = ${p.pedido_id} FOR UPDATE`;
		// checkout order waiting for payment (or expired only for lack of payment: paid late still counts, the store
		// checks the stock), or an order of the older flow already separated by the store
		const statusAllowsPayment =
			ped?.status === 'AGUARDANDO_PAGAMENTO' || ped?.status === 'PAGAMENTO_PENDENTE' || (ped?.status === 'EXPIRADO' && ped.motivo === MOTIVO_NAO_PAGO);
		const couponClaimed = statusAllowsPayment && ped?.coupon_bp
			? (await tx`UPDATE site_coupon_redemption SET redeemed_at = ${pagoEm}
				WHERE order_id = ${p.pedido_id} AND redeemed_at IS NULL RETURNING code`).length > 0
			: true;
		const pagavel = statusAllowsPayment && couponClaimed;
		if (!pagavel) {
			const motivo = ped?.status === 'PAGO' || ped?.status === 'ENTREGUE' ? 'Pedido já pago por outro pagamento' : 'Pedido encerrado antes do pagamento';
			await tx`UPDATE mp_pagamento SET status = 'ESTORNAR', mp_pagamento_id = ${pagamentoId}, motivo = ${motivo}, atualizado_em = now() WHERE id = ${p.id}`;
			return false;
		}
		// the store PC gets the order only now, followed by its payment (no-op for older orders already sent)
		await enfileirarPedido(tx, p.pedido_id!);
		const [evento] = await tx<{ id: string }[]>`
			INSERT INTO pdv_evento (tipo, pedido_id, payload)
			VALUES ('PAGAMENTO_APROVADO', ${p.pedido_id}, ${tx.json({ pagamentoId, valorCentavos: p.valor_centavos, metodo: p.metodo, pagoEm: pagoEm.toISOString() })})
			RETURNING id`;
		await tx`UPDATE mp_pagamento SET status = 'APROVADO', mp_pagamento_id = ${pagamentoId}, aprovado_em = ${pagoEm}, evento_id = ${evento.id}, atualizado_em = now() WHERE id = ${p.id}`;
		// O cliente já vê "pago"; se a loja recusar (ex.: cancelou antes), o ack devolve o dinheiro e corrige o status
		await tx`UPDATE pdv_pedido SET status = 'PAGO', motivo = NULL, valido_ate = NULL, atualizado_em = now() WHERE id = ${p.pedido_id}`;
		return true;
	}
	const eventoId = await registrarMensalidade(tx, p.membro_id!, { valorCentavos: p.valor_centavos, pagamentoId, metodo: p.metodo === 'PIX' ? 'PIX' : 'CREDITO', pagoEm });
	if (!eventoId) {
		await tx`UPDATE mp_pagamento SET status = 'ESTORNAR', mp_pagamento_id = ${pagamentoId}, motivo = 'Pago depois de a assinatura ser cancelada', atualizado_em = now() WHERE id = ${p.id}`;
		return false;
	}
	await tx`UPDATE mp_pagamento SET status = 'APROVADO', mp_pagamento_id = ${pagamentoId}, aprovado_em = ${pagoEm}, evento_id = ${eventoId}, atualizado_em = now() WHERE id = ${p.id}`;
	return true;
}

type LinhaMembro = {
	id: string; nivel: number; forma: 'CARTAO' | 'PIX'; status: 'PENDENTE' | 'ATIVA' | 'CANCELADA'; nome: string; cpf: string; email: string; telefone: string;
	initial_coupon_bp: number | null; initial_card_pending: boolean; renewable_from: Date | null; mp_assinatura: string | null; pago_ate: Date | null; nivel_pendente: number | null; troca_imediata: boolean;
};

/**
 * Monthly fee paid: adds a month, activates the member and tells the PDV (which opens the cycle with entries and
 * consumação). A cancelled subscription (or one replaced by a new sign-up) is not revived: returns null and the
 * payment is left to refund (Pix is refunded automatically; for card, the health email warns).
 */
async function registrarMensalidade(tx: Tx, membroId: string, pg: { valorCentavos: number; pagamentoId: string; metodo: 'PIX' | 'CREDITO'; pagoEm: Date }) {
	const [m] = await tx<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${membroId} FOR UPDATE`;
	if (!m || m.status === 'CANCELADA') return null;
	if (!m.pago_ate && m.initial_coupon_bp) {
		const claimed = await tx`
			UPDATE site_coupon_redemption SET redeemed_at = ${pg.pagoEm}
			WHERE member_id = ${m.id} AND redeemed_at IS NULL
			RETURNING code`;
		if (claimed.length === 0) return null;
	}
	// Plan change (015): a payment of the pending plan's price applies it. Upgrade = the new month starts now (the store PC
	// ends the running cycle; a month paid ahead moves after the new one); downgrade = the usual renewal.
	const [sync] = await tx<{ planos: { nivel: number; precoCentavos: number }[] | null }[]>`SELECT planos FROM pdv_sync WHERE id = 1`;
	const pending = m.nivel_pendente ? (sync?.planos ?? []).find((p) => p.nivel === m.nivel_pendente) : undefined;
	const applies = !!pending && pending.precoCentavos === pg.valorCentavos;
	const immediate = applies && m.troca_imediata;
	const nivel = applies ? pending!.nivel : m.nivel;
	const paidAhead = !!m.pago_ate && m.pago_ate.getTime() - pg.pagoEm.getTime() > 32 * 86_400_000;
	const pagoAte = immediate ? somarUmMes(paidAhead ? somarUmMes(pg.pagoEm) : pg.pagoEm) : novoPagoAte(m.pago_ate, pg.pagoEm);
	await tx`
		UPDATE membro SET pago_ate = ${pagoAte}, status = 'ATIVA', mp_link = NULL, nivel = ${nivel},
			initial_card_pending = false,
			renewable_from = CASE WHEN forma = 'CARTAO' AND mp_assinatura IS NULL AND pago_ate IS NULL THEN ${pagoAte} ELSE renewable_from END,
			nivel_pendente = ${applies ? null : m.nivel_pendente}, troca_imediata = ${applies ? false : m.troca_imediata}, atualizado_em = now()
		WHERE id = ${m.id}`;
	const [evento] = await tx<{ id: string }[]>`
		INSERT INTO pdv_evento (tipo, membro_id, payload)
		VALUES ('ASSINATURA_PAGA', ${m.id}, ${tx.json({
			nivel,
			...(immediate ? { imediato: true } : {}),
			valorCentavos: pg.valorCentavos,
			pagamentoId: pg.pagamentoId,
			metodo: pg.metodo,
			forma: m.forma,
			pagoEm: pg.pagoEm.toISOString(),
			mpAssinatura: m.mp_assinatura,
			cliente: { nome: m.nome, cpf: m.cpf, email: m.email, telefone: m.telefone },
		})})
		RETURNING id`;
	return evento.id;
}

// ─── Assinatura no cartão ───────────────────────────────

/** Aviso `subscription_preapproval`: cartão cadastrado, pausado ou cancelado no Mercado Pago. */
export async function processarAssinaturaMp(id: string) {
	const a = await buscarAssinatura(id);
	if (a.referencia?.tipo !== 'ASSINATURA') return 'IGNORADO';
	const db = sql();
	// Cartão cadastrado: o link do checkout não serve mais (a página da assinatura para de oferecer)
	await db`
		UPDATE membro SET mp_assinatura = coalesce(mp_assinatura, ${a.id}), mp_link = CASE WHEN ${a.status} = 'authorized' THEN NULL ELSE mp_link END, atualizado_em = now()
		WHERE id = ${a.referencia.id}`;
	// An upgrade replaced this card subscription with a new one: its cancellation is not the member's
	const [atual] = await db<{ mp_assinatura: string | null }[]>`SELECT mp_assinatura FROM membro WHERE id = ${a.referencia.id}`;
	if (atual && atual.mp_assinatura !== a.id) return 'SUBSTITUIDA';
	if (a.status === 'cancelled') {
		await registrarCancelamento(a.referencia.id, 'Cancelada no Mercado Pago');
		return 'CANCELADA';
	}
	return a.status.toUpperCase();
}

/**
 * Aviso `subscription_authorized_payment`: o Mercado Pago tentou cobrar a mensalidade. Só vale com o pagamento
 * aprovado (confirmado em /v1/payments). Cada pagamento entra uma vez só (mp_pagamento_id único).
 */
export async function processarCobrancaMp(id: string) {
	const c = await buscarCobranca(id);
	if (!c.pagamentoId || c.pagamentoStatus !== 'approved') return 'PENDENTE';
	const pg = await buscarPagamento(c.pagamentoId);
	if (pg.status !== 'approved' || !pg.valorCentavos) return 'PENDENTE';
	const db = sql();
	let [m] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE mp_assinatura = ${c.assinaturaId}`;
	if (!m) {
		// a cobrança pode chegar antes do aviso do cartão cadastrado: a referência da assinatura diz de quem é
		const a = await buscarAssinatura(c.assinaturaId);
		if (a.referencia?.tipo !== 'ASSINATURA') return 'IGNORADO';
		// a late charge of a card subscription replaced by an upgrade still counts, without taking the id back
		[m] = await db<LinhaMembro[]>`UPDATE membro SET mp_assinatura = coalesce(mp_assinatura, ${a.id}), atualizado_em = now() WHERE id = ${a.referencia.id} RETURNING *`;
		if (!m) return 'IGNORADO';
	}
	return db.begin(async (tx) => {
		const [novo] = await tx<LinhaPagamento[]>`
			INSERT INTO mp_pagamento (id, tipo, membro_id, mp_pagamento_id, valor_centavos, metodo, status, aprovado_em)
			VALUES (${randomUUID()}, 'ASSINATURA', ${m.id}, ${pg.id}, ${pg.valorCentavos}, 'CREDITO', 'APROVADO', ${pg.aprovadoEm ? new Date(pg.aprovadoEm) : new Date()})
			ON CONFLICT (mp_pagamento_id) DO NOTHING
			RETURNING *`;
		if (!novo) return 'REPETIDO';
		const eventoId = await registrarMensalidade(tx, m.id, { valorCentavos: novo.valor_centavos, pagamentoId: pg.id, metodo: 'CREDITO', pagoEm: novo.aprovado_em ?? novo.criado_em });
		if (!eventoId) {
			await tx`UPDATE mp_pagamento SET status = 'ESTORNAR', motivo = 'Cobrado no cartão depois de a assinatura ser cancelada: devolva pelo app do Mercado Pago' WHERE id = ${novo.id}`;
			return 'ESTORNAR';
		}
		await tx`UPDATE mp_pagamento SET evento_id = ${eventoId} WHERE id = ${novo.id}`;
		return 'APROVADO';
	});
}

/** Marca a assinatura como cancelada e avisa o PDV (uma vez só). O mês pago continua valendo lá. */
export async function registrarCancelamento(membroId: string, motivo: string) {
	return sql().begin(async (tx) => {
		const [m] = await tx<{ status: string }[]>`SELECT status FROM membro WHERE id = ${membroId} FOR UPDATE`;
		if (!m || m.status === 'CANCELADA') return false;
		await tx`UPDATE membro SET status = 'CANCELADA', mp_link = NULL, initial_card_pending = false, atualizado_em = now() WHERE id = ${membroId}`;
		// Assinatura que nunca foi paga não existe no PDV: não precisa avisar
		if (m.status === 'ATIVA') {
			await tx`INSERT INTO pdv_evento (tipo, membro_id, payload) VALUES ('ASSINATURA_CANCELADA', ${membroId}, ${tx.json({ motivo })})`;
		}
		return true;
	});
}

// ─── Devoluções ─────────────────────────────────────────

/**
 * Devolve os Pix de pedido que a loja recusou (ESTORNAR). Roda depois do ack do PDV e na faxina diária; falha fica
 * para a próxima vez (o e-mail de saúde avisa). Mensalidade no cartão não é devolvida sozinha: a loja resolve.
 */
export async function estornarPendentes() {
	if (!mercadoPagoConfigurado()) return { estornados: 0, falhas: 0 };
	const db = sql();
	// order payments of any kind; monthly card fees are left to the store (see the health email)
	const pendentes = await db<{ id: string; mp_order_id: string | null; mp_pagamento_id: string | null; motivo: string | null }[]>`
		SELECT id, mp_order_id, mp_pagamento_id, motivo FROM mp_pagamento
		WHERE status = 'ESTORNAR' AND (mp_order_id IS NOT NULL OR (tipo = 'PEDIDO' AND mp_pagamento_id IS NOT NULL))
		ORDER BY atualizado_em LIMIT 20`;
	let estornados = 0;
	let falhas = 0;
	for (const p of pendentes) {
		try {
			try {
				// a própria linha é a chave de idempotência
				if (p.mp_order_id) await estornarOrder(p.mp_order_id, p.id);
				else await estornarPagamento(p.mp_pagamento_id!, p.id);
			} catch (error) {
				// Devolvido numa tentativa anterior que não chegou a gravar aqui: conta como devolvido
				if (!(error instanceof ErroMercadoPago && ((error.status === 409 && /already_refunded/.test(error.message)) || /4296/.test(error.message)))) throw error;
			}
			await db`UPDATE mp_pagamento SET status = 'ESTORNADO', atualizado_em = now() WHERE id = ${p.id}`;
			estornados++;
		} catch (error) {
			falhas++;
			const msg = error instanceof Error ? error.message : String(error);
			console.error('[pagamentos] estorno falhou', p.id, msg);
			await db`UPDATE mp_pagamento SET motivo = ${`${(p.motivo ?? '').split(' · estorno:')[0]} · estorno: ${msg}`.slice(0, 500)}, atualizado_em = now() WHERE id = ${p.id}`;
		}
	}
	return { estornados, falhas };
}
