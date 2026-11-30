import type postgres from 'postgres';
import { sql } from './db';
import { expirouSemPagamento } from './pdv/estoque';
import { hashCpf, normalizeCouponCode, type SiteCouponConfig } from './pdv/sync';
import { MINUTOS_PARA_PAGAR, PdvError, type StatusPedido } from './pdv/types';

export const COUPON_ORDER_CONTRACT = 6;

type Db = postgres.Sql | postgres.TransactionSql;

export function trimCouponCode(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}

export async function couponCustomer(email: string) {
	const normalized = email.trim().toLowerCase();
	const db = sql();
	const [customer] = await db<{ cpf_hash: string }[]>`
		SELECT cpf_hash FROM pdv_customer WHERE lower(email) = ${normalized} AND cpf_hash IS NOT NULL ORDER BY id LIMIT 1`;
	if (customer) return customer.cpf_hash;
	const [member] = await db<{ cpf: string }[]>`
		SELECT cpf FROM membro WHERE lower(email) = ${normalized} AND cpf <> '' ORDER BY criado_em DESC LIMIT 1`;
	if (member) return hashCpf(member.cpf);
	throw couponError('Entre com uma conta que tenha CPF cadastrado para usar um cupom.');
}

export function couponError(message: string) {
	return new PdvError('DADOS_INVALIDOS', message, 409, { campo: 'coupon' });
}

export async function readCoupon(tx: Db, value: unknown) {
	const code = normalizeCouponCode(value);
	const [row] = await tx<{ site_coupons: SiteCouponConfig[] }[]>`SELECT site_coupons FROM pdv_sync WHERE id = 1`;
	const coupon = row?.site_coupons.find((item) => item.code === code);
	if (!coupon) throw couponError('Cupom inválido ou desativado. Confira o código ou deixe o campo em branco.');
	return coupon;
}

export async function assertCouponAvailable(
	tx: Db,
	code: string,
	customer: string,
	options?: { replaceableMemberCpf?: string },
) {
	const [redemption] = await tx<{ order_id: string | null; member_id: string | null; redeemed_at: Date | null }[]>`
		SELECT order_id, member_id, redeemed_at FROM site_coupon_redemption
		WHERE code = ${code} AND customer_hash = ${customer}`;
	if (!redemption) return;
	if (redemption.redeemed_at) throw couponError('Você já usou este cupom.');
	if (redemption.order_id) {
		const [order] = await tx<{ status: StatusPedido; criado_em: Date }[]>`
			SELECT status, criado_em FROM pdv_pedido WHERE id = ${redemption.order_id}`;
		if (order && !['EXPIRADO', 'CANCELADO', 'RECUSADO'].includes(order.status) && !expirouSemPagamento(order.status, order.criado_em, MINUTOS_PARA_PAGAR)) {
			throw couponError('Você já tem um pagamento em aberto com este cupom.');
		}
	}
	if (redemption.member_id) {
		const [member] = await tx<{ status: string; cpf: string; initial_card_pending: boolean }[]>`
			SELECT status, cpf, initial_card_pending FROM membro WHERE id = ${redemption.member_id}`;
		if (member && member.status !== 'CANCELADA') {
			const replaceable =
				Boolean(options?.replaceableMemberCpf) &&
				member.cpf === options!.replaceableMemberCpf &&
				member.status === 'PENDENTE' &&
				!member.initial_card_pending;
			if (!replaceable) {
				throw couponError('Você já usou este cupom ou tem um pagamento em aberto com ele.');
			}
		}
	}
}

export async function reserveCoupon(tx: postgres.TransactionSql, coupon: SiteCouponConfig, customer: string, target: { orderId?: string; memberId?: string }) {
	const [row] = await tx`
		INSERT INTO site_coupon_redemption (code, customer_hash, order_id, member_id, discount_bp)
		VALUES (${coupon.code}, ${customer}, ${target.orderId ?? null}, ${target.memberId ?? null}, ${coupon.discountBp})
		ON CONFLICT (code, customer_hash) DO UPDATE SET
			order_id = excluded.order_id, member_id = excluded.member_id, discount_bp = excluded.discount_bp
		WHERE site_coupon_redemption.redeemed_at IS NULL AND (
			EXISTS (
				SELECT 1 FROM pdv_pedido WHERE id = site_coupon_redemption.order_id AND (
					status IN ('EXPIRADO', 'CANCELADO', 'RECUSADO')
					OR (status = 'AGUARDANDO_PAGAMENTO' AND criado_em < now() - make_interval(mins => ${MINUTOS_PARA_PAGAR}))
				)
			)
			OR (site_coupon_redemption.order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pdv_pedido WHERE id = site_coupon_redemption.order_id))
			OR EXISTS (SELECT 1 FROM membro WHERE id = site_coupon_redemption.member_id AND status = 'CANCELADA')
			OR (site_coupon_redemption.member_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM membro WHERE id = site_coupon_redemption.member_id))
		)
		RETURNING code`;
	if (!row) throw couponError('Você já usou este cupom ou tem um pagamento em aberto com ele.');
}

export async function releaseOrderCoupon(tx: Db, orderId: string) {
	await tx`DELETE FROM site_coupon_redemption WHERE order_id = ${orderId}`;
}

export async function membershipCoupon(email: string | undefined, cpf: string, rawCode: unknown) {
	const code = trimCouponCode(rawCode);
	if (!code) throw couponError('Cupom inválido ou desativado. Confira o código ou deixe o campo em branco.');
	if (!email) throw couponError('Entre na sua conta para usar um cupom.');
	const customer = await couponCustomer(email);
	if (customer !== hashCpf(cpf)) throw couponError('Use o CPF da sua conta para aplicar o cupom.');
	const db = sql();
	const coupon = await readCoupon(db, code);
	await assertCouponAvailable(db, coupon.code, customer, { replaceableMemberCpf: cpf });
	return { coupon, customer };
}
