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

/** Grava a cobrança Pix criada no Mercado Pago. */
async function gravarPix(tx: Tx, order: OrderMp, alvo: { pedidoId?: string; membroId?: string }, valorCentavos: number) {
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

/** Cancela no Mercado Pago os Pix ainda pendentes (vencendo) antes de gerar outro. Falha não impede o novo. */
export async function cancelarPixAntigos(tx: Tx, alvo: { pedidoId?: string; membroId?: string }) {
	const antigos = alvo.pedidoId
		? await tx<{ id: string; mp_order_id: string }[]>`SELECT id, mp_order_id FROM mp_pagamento WHERE pedido_id = ${alvo.pedidoId} AND status = 'PENDENTE' AND mp_order_id IS NOT NULL`
		: await tx<{ id: string; mp_order_id: string }[]>`SELECT id, mp_order_id FROM mp_pagamento WHERE membro_id = ${alvo.membroId!} AND status = 'PENDENTE' AND mp_order_id IS NOT NULL`;
	for (const a of antigos) {
		try {
			await cancelarOrder(a.mp_order_id);
			await tx`UPDATE mp_pagamento SET status = 'EXPIRADO', atualizado_em = now() WHERE id = ${a.id}`;
		} catch (error) {
			// já pago ou já vencido no Mercado Pago: a conciliação resolve
			console.error('[pagamentos] não deu para cancelar o Pix antigo', a.mp_order_id, error instanceof Error ? error.message : error);
		}
	}
}

/**
 * Pix pendente que já venceu: consulta o Mercado Pago antes de dar por perdido. Cobre o aviso (webhook) que não
 * chegou com o cliente já fora da página: pago vira aprovado, vencido vira expirado. Roda na faxina e na saúde.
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

/** Gera (ou devolve o que já está aberto) o Pix de um pedido que a loja já separou. */
export async function pixDoPedido(pedidoId: string, email: string): Promise<PixPublico> {
	if (!mercadoPagoConfigurado()) throw new PdvError('STATUS_INVALIDO', 'O pagamento pelo site está desligado agora. Combina pelo WhatsApp.', 503);
	const e = email.trim().toLowerCase();
	if (!emailValido(e)) throw new PdvError('CONTATO_INVALIDO', 'Informe um e-mail válido (o Mercado Pago manda o comprovante para ele).');
	return sql().begin(async (tx) => {
		const [p] = await tx<{ id: string; numero: number; status: string; total_pix_centavos: number | null; valido_ate: Date | null; versao_pdv: number | null }[]>`
			SELECT p.id, p.numero, p.status, p.total_pix_centavos, p.valido_ate, s.versao_pdv
			FROM pdv_pedido p, pdv_sync s WHERE p.id = ${pedidoId} AND s.id = 1 FOR UPDATE OF p`;
		if (!p) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
		// Primeiro o pedido: um Pix ainda aberto de um pedido que a loja cancelou não pode voltar para a tela
		if (!pagavelOnline({ status: p.status as never, total_pix_centavos: p.total_pix_centavos, valido_ate: p.valido_ate }, (p.versao_pdv ?? 0) >= 3)) {
			const motivo =
				p.status === 'PAGO' || p.status === 'ENTREGUE'
					? 'Este pedido já está pago.'
					: p.status === 'PAGAMENTO_PENDENTE'
						? `O prazo para pagar está acabando (menos de ${MARGEM_PAGAMENTO_MIN} min). Combina pelo WhatsApp.`
						: 'Este pedido não está esperando pagamento.';
			throw new PdvError('STATUS_INVALIDO', motivo, 409);
		}
		const aberto = await pixAberto(tx, { pedidoId });
		if (aberto) return publico(aberto);
		// Pix anterior quase vencendo: cancela no Mercado Pago para não ficarem dois códigos pagáveis
		// (se o cancelamento falhar e os dois forem pagos, o segundo é recusado pela loja e devolvido)
		await cancelarPixAntigos(tx, { pedidoId });
		const order = await criarPix({
			ref: { tipo: 'PEDIDO', id: p.id },
			valorCentavos: p.total_pix_centavos!,
			email: e,
			descricao: `Jokenpo · pedido #${p.numero} do site`,
			minutos: MINUTOS_PIX,
		});
		return publico(await gravarPix(tx, order, { pedidoId: p.id }, p.total_pix_centavos!));
	});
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
			await processarOrder(await buscarOrder(p.mp_order_id));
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
export async function processarOrder(order: OrderMp): Promise<'APROVADO' | 'EXPIRADO' | 'PENDENTE' | 'IGNORADO'> {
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
				return 'EXPIRADO';
			}
			await aprovar(tx, p, pagamentoId, new Date());
			return 'APROVADO';
		}
		if (orderEncerrada(order) && p.status === 'PENDENTE') {
			await tx`UPDATE mp_pagamento SET status = 'EXPIRADO', atualizado_em = now() WHERE id = ${p.id}`;
			return 'EXPIRADO';
		}
		return p.status === 'APROVADO' ? 'APROVADO' : 'PENDENTE';
	});
}

async function aprovar(tx: Tx, p: LinhaPagamento, pagamentoId: string, pagoEm: Date) {
	if (p.tipo === 'PEDIDO') {
		const [evento] = await tx<{ id: string }[]>`
			INSERT INTO pdv_evento (tipo, pedido_id, payload)
			VALUES ('PAGAMENTO_APROVADO', ${p.pedido_id}, ${tx.json({ pagamentoId, valorCentavos: p.valor_centavos, metodo: p.metodo, pagoEm: pagoEm.toISOString() })})
			RETURNING id`;
		await tx`UPDATE mp_pagamento SET status = 'APROVADO', mp_pagamento_id = ${pagamentoId}, aprovado_em = ${pagoEm}, evento_id = ${evento.id}, atualizado_em = now() WHERE id = ${p.id}`;
		// O cliente já vê "pago"; se a loja recusar (ex.: cancelou antes), o ack devolve o dinheiro e corrige o status
		await tx`UPDATE pdv_pedido SET status = 'PAGO', motivo = NULL, atualizado_em = now() WHERE id = ${p.pedido_id} AND status = 'PAGAMENTO_PENDENTE'`;
		return;
	}
	const eventoId = await registrarMensalidade(tx, p.membro_id!, { valorCentavos: p.valor_centavos, pagamentoId, metodo: p.metodo, pagoEm });
	await tx`UPDATE mp_pagamento SET status = 'APROVADO', mp_pagamento_id = ${pagamentoId}, aprovado_em = ${pagoEm}, evento_id = ${eventoId}, atualizado_em = now() WHERE id = ${p.id}`;
}

type LinhaMembro = {
	id: string; nivel: number; forma: 'CARTAO' | 'PIX'; status: 'PENDENTE' | 'ATIVA' | 'CANCELADA'; nome: string; cpf: string; email: string; telefone: string;
	mp_assinatura: string | null; pago_ate: Date | null;
};

/** Mensalidade paga: soma um mês, ativa o membro e avisa o PDV (que abre o ciclo com inscrições e consumação). */
async function registrarMensalidade(tx: Tx, membroId: string, pg: { valorCentavos: number; pagamentoId: string; metodo: 'PIX' | 'CREDITO'; pagoEm: Date }) {
	const [m] = await tx<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${membroId} FOR UPDATE`;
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
