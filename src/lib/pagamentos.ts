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
import { novoPagoAte } from './membros';
import { buscarAssinatura, buscarCobranca, buscarOrder, buscarPagamento, cancelarOrder, criarPix, ErroMercadoPago, estornarOrder, mercadoPagoConfigurado } from './mp/cliente';
import { orderEncerrada, orderPaga, type OrderMp } from './mp/regras';
import { MARGEM_PAGAMENTO_MIN, pagavelOnline } from './pdv/cloud';
import { PdvError } from './pdv/types';

type Tx = postgres.Sql | postgres.TransactionSql;

/** O Pix vale 30 min (o mínimo do Mercado Pago); o site só oferece pagar com 35 min de folga no prazo da loja. */
export const MINUTOS_PIX = 30;

export type PixPublico = {
	status: 'PENDENTE' | 'APROVADO' | 'EXPIRADO' | 'ESTORNAR' | 'ESTORNADO';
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
	metodo: 'PIX' | 'CREDITO';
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
	valorCentavos: p.valor_centavos,
	qrCode: p.status === 'PENDENTE' ? p.qr_code : null,
	qrCodeBase64: p.status === 'PENDENTE' ? p.qr_code_base64 : null,
	ticketUrl: p.status === 'PENDENTE' ? p.ticket_url : null,
	expiraEm: p.expira_em?.toISOString() ?? null,
});

const emailValido = (e: string) => e.length <= 120 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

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
		WHERE status = 'PENDENTE' AND mp_order_id IS NOT NULL AND expira_em < now() - interval '5 minutes'
		ORDER BY expira_em LIMIT ${limite}`;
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

// ─── Pix do pedido ──────────────────────────────────────

type LinhaPagavel = { id: string; numero: number; status: string; total_pix_centavos: number | null; valido_ate: Date | null; versao_pdv: number | null };

/** Can the order still be paid on the site? If not, throws the reason for the customer. */
function conferirPagavel(p: LinhaPagavel | undefined): asserts p is LinhaPagavel {
	if (!p) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
	if (pagavelOnline({ status: p.status as never, total_pix_centavos: p.total_pix_centavos, valido_ate: p.valido_ate }, (p.versao_pdv ?? 0) >= 3)) return;
	const motivo =
		p.status === 'PAGO' || p.status === 'ENTREGUE'
			? 'Este pedido já está pago.'
			: p.status === 'PAGAMENTO_PENDENTE'
				? `Não dá mais para pagar este pedido por aqui (o prazo está acabando ou a loja já está recebendo no balcão). Combina pelo WhatsApp.`
				: 'Este pedido não está esperando pagamento.';
	throw new PdvError('STATUS_INVALIDO', motivo, 409);
}
const lerPagavel = (db: Tx, id: string) => db<LinhaPagavel[]>`
	SELECT p.id, p.numero, p.status, p.total_pix_centavos, p.valido_ate, s.versao_pdv FROM pdv_pedido p, pdv_sync s WHERE p.id = ${id} AND s.id = 1`;

/** Gera (ou devolve o que já está aberto) o Pix de um pedido que a loja já separou. */
export async function pixDoPedido(pedidoId: string, email: string): Promise<PixPublico> {
	if (!mercadoPagoConfigurado()) throw new PdvError('STATUS_INVALIDO', 'O pagamento pelo site está desligado agora. Combina pelo WhatsApp.', 503);
	if (!UUID.test(pedidoId)) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
	const e = email.trim().toLowerCase();
	if (!emailValido(e)) throw new PdvError('CONTATO_INVALIDO', 'Informe um e-mail válido (o Mercado Pago manda o comprovante para ele).');
	// Order first: an open Pix of an order the store cancelled must not come back to the screen
	const [p] = await lerPagavel(sql(), pedidoId);
	conferirPagavel(p);
	return novoPix(
		{ pedidoId },
		{
			valorCentavos: p.total_pix_centavos!,
			email: e,
			descricao: `Jokenpo · pedido #${p.numero} do site`,
			// again with the order locked: the store may have cancelled while Mercado Pago was answering
			conferir: async (tx) => {
				const [agora] = await lerPagavel(tx, pedidoId);
				conferirPagavel(agora);
				if (agora.total_pix_centavos !== p.total_pix_centavos) throw new PdvError('STATUS_INVALIDO', 'O valor do pedido mudou. Tenta de novo.', 409);
			},
		},
	);
}

/**
 * Situação do Pix de um pedido (a sacola consulta enquanto mostra o QR). Se faz mais de 20 s que ninguém consultou
 * o Mercado Pago, consulta agora: assim um aviso (webhook) perdido não deixa o cliente esperando.
 */
export async function estadoDoPix(alvo: { pedidoId?: string; membroId?: string }): Promise<PixPublico | null> {
	const db = sql();
	const [p] = alvo.pedidoId
		? await db<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE pedido_id = ${alvo.pedidoId} AND metodo = 'PIX' ORDER BY criado_em DESC LIMIT 1`
		: await db<LinhaPagamento[]>`SELECT * FROM mp_pagamento WHERE membro_id = ${alvo.membroId!} AND metodo = 'PIX' ORDER BY criado_em DESC LIMIT 1`;
	if (!p) return null;
	if (p.status === 'PENDENTE' && p.mp_order_id && (!p.consultado_em || Date.now() - p.consultado_em.getTime() > 20_000) && mercadoPagoConfigurado()) {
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
			if (order.totalCentavos !== p.valor_centavos) {
				await tx`UPDATE mp_pagamento SET status = 'ESTORNAR', mp_pagamento_id = ${pagamentoId}, motivo = ${`Valor pago (${order.totalCentavos}) diferente do cobrado`}, atualizado_em = now() WHERE id = ${p.id}`;
				return 'ESTORNAR';
			}
			return (await aprovar(tx, p, pagamentoId, new Date())) ? 'APROVADO' : 'ESTORNAR';
		}
		if (orderEncerrada(order) && p.status === 'PENDENTE') {
			await tx`UPDATE mp_pagamento SET status = 'EXPIRADO', atualizado_em = now() WHERE id = ${p.id}`;
			return 'EXPIRADO';
		}
		return p.status === 'APROVADO' ? 'APROVADO' : 'PENDENTE';
	});
}

/** false = not approved (monthly fee for a cancelled subscription): the payment is left to refund. */
async function aprovar(tx: Tx, p: LinhaPagamento, pagamentoId: string, pagoEm: Date): Promise<boolean> {
	if (p.tipo === 'PEDIDO') {
		const [evento] = await tx<{ id: string }[]>`
			INSERT INTO pdv_evento (tipo, pedido_id, payload)
			VALUES ('PAGAMENTO_APROVADO', ${p.pedido_id}, ${tx.json({ pagamentoId, valorCentavos: p.valor_centavos, metodo: p.metodo, pagoEm: pagoEm.toISOString() })})
			RETURNING id`;
		await tx`UPDATE mp_pagamento SET status = 'APROVADO', mp_pagamento_id = ${pagamentoId}, aprovado_em = ${pagoEm}, evento_id = ${evento.id}, atualizado_em = now() WHERE id = ${p.id}`;
		// O cliente já vê "pago"; se a loja recusar (ex.: cancelou antes), o ack devolve o dinheiro e corrige o status
		await tx`UPDATE pdv_pedido SET status = 'PAGO', motivo = NULL, atualizado_em = now() WHERE id = ${p.pedido_id} AND status = 'PAGAMENTO_PENDENTE'`;
		return true;
	}
	const eventoId = await registrarMensalidade(tx, p.membro_id!, { valorCentavos: p.valor_centavos, pagamentoId, metodo: p.metodo, pagoEm });
	if (!eventoId) {
		await tx`UPDATE mp_pagamento SET status = 'ESTORNAR', mp_pagamento_id = ${pagamentoId}, motivo = 'Pago depois de a assinatura ser cancelada', atualizado_em = now() WHERE id = ${p.id}`;
		return false;
	}
	await tx`UPDATE mp_pagamento SET status = 'APROVADO', mp_pagamento_id = ${pagamentoId}, aprovado_em = ${pagoEm}, evento_id = ${eventoId}, atualizado_em = now() WHERE id = ${p.id}`;
	return true;
}

type LinhaMembro = {
	id: string; nivel: number; forma: 'CARTAO' | 'PIX'; status: 'PENDENTE' | 'ATIVA' | 'CANCELADA'; nome: string; cpf: string; email: string; telefone: string;
	mp_assinatura: string | null; pago_ate: Date | null;
};

/**
 * Monthly fee paid: adds a month, activates the member and tells the PDV (which opens the cycle with entries and
 * consumação). A cancelled subscription (or one replaced by a new sign-up) is not revived: returns null and the
 * payment is left to refund (Pix is refunded automatically; for card, the health email warns).
 */
async function registrarMensalidade(tx: Tx, membroId: string, pg: { valorCentavos: number; pagamentoId: string; metodo: 'PIX' | 'CREDITO'; pagoEm: Date }) {
	const [m] = await tx<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${membroId} FOR UPDATE`;
	if (m.status === 'CANCELADA') return null;
	await tx`
		UPDATE membro SET pago_ate = ${novoPagoAte(m.pago_ate, pg.pagoEm)}, status = 'ATIVA', mp_link = NULL, atualizado_em = now()
		WHERE id = ${m.id}`;
	const [evento] = await tx<{ id: string }[]>`
		INSERT INTO pdv_evento (tipo, membro_id, payload)
		VALUES ('ASSINATURA_PAGA', ${m.id}, ${tx.json({
			nivel: m.nivel,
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
		[m] = await db<LinhaMembro[]>`UPDATE membro SET mp_assinatura = ${a.id}, atualizado_em = now() WHERE id = ${a.referencia.id} RETURNING *`;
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
		await tx`UPDATE membro SET status = 'CANCELADA', mp_link = NULL, atualizado_em = now() WHERE id = ${membroId}`;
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
	const pendentes = await db<{ id: string; mp_order_id: string; motivo: string | null }[]>`
		SELECT id, mp_order_id, motivo FROM mp_pagamento WHERE status = 'ESTORNAR' AND mp_order_id IS NOT NULL ORDER BY atualizado_em LIMIT 20`;
	let estornados = 0;
	let falhas = 0;
	for (const p of pendentes) {
		try {
			try {
				await estornarOrder(p.mp_order_id, p.id); // a própria linha é a chave de idempotência
			} catch (error) {
				// Devolvido numa tentativa anterior que não chegou a gravar aqui: conta como devolvido
				if (!(error instanceof ErroMercadoPago && error.status === 409 && /already_refunded/.test(error.message))) throw error;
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
