/**
 * Regras puras da integração com o Mercado Pago (sem rede e sem banco), testadas em regras.test.ts.
 * O cliente HTTP fica em cliente.ts; o fluxo (banco, eventos para o PDV) em src/lib/pagamentos.ts.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** O Mercado Pago recebe valor em reais com duas casas, como texto ("47.50"). */
export const centavosParaValor = (centavos: number) => (centavos / 100).toFixed(2);

export const valorParaCentavos = (v: unknown): number | null => {
	const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
	return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

// ─── Referência externa (liga a cobrança no Mercado Pago ao pedido ou ao membro) ──

export type Referencia = { tipo: 'PEDIDO' | 'ASSINATURA'; id: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "ped-<uuid>" ou "mem-<uuid>": só letras, números e hífen, dentro dos 64 caracteres do Mercado Pago. */
export const referencia = (r: Referencia) => `${r.tipo === 'PEDIDO' ? 'ped' : 'mem'}-${r.id}`;

export function lerReferencia(v: unknown): Referencia | null {
	if (typeof v !== 'string') return null;
	const m = /^(ped|mem)-(.+)$/.exec(v);
	if (!m || !UUID.test(m[2])) return null;
	return { tipo: m[1] === 'ped' ? 'PEDIDO' : 'ASSINATURA', id: m[2].toLowerCase() };
}

// ─── Order (Pix pela Orders API) ────────────────────────

export type OrderMp = {
	id: string;
	status: string; // created, action_required, processing, processed, canceled, failed, refunded, expired...
	statusDetail: string;
	referencia: Referencia | null;
	totalCentavos: number | null;
	pagamento: {
		id: string;
		status: string;
		qrCode: string | null;
		qrCodeBase64: string | null;
		ticketUrl: string | null;
		expiraEm: string | null;
	} | null;
};

const texto = (v: unknown) => (typeof v === 'string' && v ? v : null);
const objeto = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Lê a order devolvida pelo Mercado Pago (POST /v1/orders e GET /v1/orders/:id). null = formato inesperado. */
export function lerOrder(json: unknown): OrderMp | null {
	if (!objeto(json)) return null;
	const id = texto(json.id);
	const status = texto(json.status);
	if (!id || !status) return null;
	const pagamentos = objeto(json.transactions) && Array.isArray(json.transactions.payments) ? json.transactions.payments : [];
	const p = pagamentos.find(objeto);
	const metodo = p && objeto(p.payment_method) ? p.payment_method : {};
	return {
		id,
		status,
		statusDetail: texto(json.status_detail) ?? '',
		referencia: lerReferencia(json.external_reference),
		// what was actually received: total_paid_amount (Orders API); without it, the payment's paid amount; last, the order total
		totalCentavos: valorParaCentavos(json.total_paid_amount ?? (p ? (p.paid_amount ?? p.amount) : undefined) ?? json.total_amount),
		pagamento: p
			? {
					id: texto(p.id) ?? '',
					status: texto(p.status) ?? '',
					qrCode: texto(metodo.qr_code),
					qrCodeBase64: texto(metodo.qr_code_base64),
					ticketUrl: texto(metodo.ticket_url),
					expiraEm: texto(p.date_of_expiration),
				}
			: null,
	};
}

/** Paid and credited (partially or fully refunded does not count). */
export const orderPaga = (o: OrderMp) => o.status === 'processed' && o.statusDetail === 'accredited';

/** Não vai mais ser paga (expirou, cancelou, falhou ou foi devolvida). */
export const orderEncerrada = (o: OrderMp) => ['canceled', 'expired', 'failed', 'refunded'].includes(o.status);

// ─── Webhook ────────────────────────────────────────────

/**
 * Confere a assinatura do webhook (cabeçalho `x-signature: ts=...,v1=...`): HMAC-SHA256, em hexadecimal, com a
 * assinatura secreta da aplicação, sobre `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` (data.id em minúsculas;
 * parte sem valor sai do texto). Mesmo válida, o site nunca confia no corpo: sempre consulta o Mercado Pago.
 */
export function webhookAssinado(a: { assinatura: string | null; requestId: string | null; dataId: string | null; segredo: string }): boolean {
	if (!a.assinatura || !a.segredo) return false;
	const partes = Object.fromEntries(
		a.assinatura.split(',').map((p) => {
			const [k, ...v] = p.trim().split('=');
			return [k, v.join('=')];
		}),
	);
	const ts = partes.ts;
	const v1 = partes.v1;
	if (!ts || !v1 || !/^[0-9a-f]+$/i.test(v1)) return false;
	const manifesto =
		(a.dataId ? `id:${a.dataId.toLowerCase()};` : '') + (a.requestId ? `request-id:${a.requestId};` : '') + `ts:${ts};`;
	const esperado = Buffer.from(createHmac('sha256', a.segredo).update(manifesto).digest('hex'));
	const recebido = Buffer.from(v1.toLowerCase());
	return esperado.length === recebido.length && timingSafeEqual(esperado, recebido);
}

/** Tipo e id do aviso (o Mercado Pago manda no corpo e/ou na query: `type`/`topic` e `data.id`/`id`). */
export function lerAviso(url: URL, corpo: unknown): { tipo: string; id: string } | null {
	const c = objeto(corpo) ? corpo : {};
	const tipo = texto(c.type) ?? texto(c.topic) ?? url.searchParams.get('type') ?? url.searchParams.get('topic');
	const dado = objeto(c.data) ? c.data : {};
	// Mercado Pago signs the data.id in the URL, so it wins (the body's is the same when both exist)
	const bruto = url.searchParams.get('data.id') ?? dado.id ?? url.searchParams.get('id');
	const id = typeof bruto === 'number' ? String(bruto) : texto(bruto);
	if (!tipo || !id || id.length > 80 || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
	return { tipo, id };
}

// ─── Assinatura no cartão (preapproval) ─────────────────

export type AssinaturaMp = { id: string; status: string; referencia: Referencia | null; link: string | null };

export function lerAssinatura(json: unknown): AssinaturaMp | null {
	if (!objeto(json)) return null;
	const id = texto(json.id);
	const status = texto(json.status);
	if (!id || !status) return null;
	return { id, status, referencia: lerReferencia(json.external_reference), link: texto(json.init_point) };
}

/** Cobrança mensal de uma assinatura (GET /authorized_payments/:id). */
export type CobrancaMp = { id: string; assinaturaId: string; pagamentoId: string | null; pagamentoStatus: string | null; valorCentavos: number | null };

export function lerCobranca(json: unknown): CobrancaMp | null {
	if (!objeto(json)) return null;
	const id = json.id === undefined || json.id === null ? null : String(json.id);
	const assinaturaId = texto(json.preapproval_id);
	if (!id || !assinaturaId) return null;
	const pg = objeto(json.payment) ? json.payment : {};
	return {
		id,
		assinaturaId,
		pagamentoId: pg.id === undefined || pg.id === null ? null : String(pg.id),
		pagamentoStatus: texto(pg.status),
		valorCentavos: valorParaCentavos(json.transaction_amount),
	};
}

/**
 * Pagamento (GET /v1/payments/:id): o que confirma que o dinheiro entrou. `tipo` is `payment_type_id`
 * (credit_card, debit_card, account_money, bank_transfer...); `canal` is the `metadata.canal` the site sets on
 * Checkout Pro preferences (Mercado Pago balance in the checkout), so only those payments are taken as orders.
 */
export type PagamentoMp = {
	id: string;
	status: string;
	valorCentavos: number | null;
	aprovadoEm: string | null;
	referencia: Referencia | null;
	tipo: string | null;
	canal: string | null;
};

export function lerPagamento(json: unknown): PagamentoMp | null {
	if (!objeto(json)) return null;
	const id = json.id === undefined || json.id === null ? null : String(json.id);
	const status = texto(json.status);
	if (!id || !status) return null;
	const metadata = objeto(json.metadata) ? json.metadata : {};
	return {
		id,
		status,
		valorCentavos: valorParaCentavos(json.transaction_amount),
		aprovadoEm: texto(json.date_approved),
		referencia: lerReferencia(json.external_reference),
		tipo: texto(json.payment_type_id),
		canal: texto(metadata.canal),
	};
}

/** Online payment method recorded for the store: Pix, credit, or debit (Mercado Pago balance counts as debit). */
export const metodoDoTipo = (tipo: string | null): 'PIX' | 'CREDITO' | 'DEBITO' =>
	tipo === 'credit_card' ? 'CREDITO' : tipo === 'bank_transfer' ? 'PIX' : 'DEBITO';

/** Customer-facing reason for a refused card (status_detail of the order or payment). */
export function motivoRecusa(detalhe: string): string {
	if (/insufficient|amount/.test(detalhe)) return 'Saldo ou limite insuficiente. Tente outro cartão ou escolha o Pix.';
	if (/bad_filled|invalid|card_number|security_code|expiration/.test(detalhe)) return 'Dados do cartão inválidos. Confira as informações e tente novamente.';
	if (/call_for_authorize/.test(detalhe)) return 'Seu banco pediu autorização. Confirme no aplicativo do banco ou tente outro cartão.';
	if (/duplicated/.test(detalhe)) return 'Pagamento já enviado recentemente. Aguarde alguns instantes.';
	return 'Pagamento recusado. Tente outro cartão ou escolha o Pix.';
}
