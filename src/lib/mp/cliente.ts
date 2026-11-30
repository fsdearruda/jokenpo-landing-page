/**
 * Chamadas ao Mercado Pago (credencial de produção da conta da loja, a mesma da maquininha Point do PDV).
 * Só formata e envia: quem decide o que fazer com a resposta é src/lib/pagamentos.ts.
 */
import { randomUUID } from 'node:crypto';
import { getSecret } from 'astro:env/server';
import {
	centavosParaValor,
	lerAssinatura,
	lerCobranca,
	lerOrder,
	lerPagamento,
	referencia,
	type AssinaturaMp,
	type CobrancaMp,
	type OrderMp,
	type PagamentoMp,
	type Referencia,
} from './regras';

const PRODUCTION = 'https://api.mercadopago.com';
/**
 * Local testing only (fake Mercado Pago): `MP_API_URL` pointing to http://localhost. Anything else, or production on
 * Vercel, always uses the real API.
 */
const API = (() => {
	const outra = process.env.MP_API_URL;
	if (!outra || process.env.VERCEL_ENV === 'production') return PRODUCTION;
	try {
		const u = new URL(outra);
		return u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname) ? outra.replace(/\/$/, '') : PRODUCTION;
	} catch {
		return PRODUCTION;
	}
})();

export class ErroMercadoPago extends Error {
	constructor(
		message: string,
		public status: number,
	) {
		super(message);
	}
}

/** Pagamento online ligado (o token da conta do Mercado Pago está na Vercel). */
export const mercadoPagoConfigurado = () => (getSecret('MP_ACCESS_TOKEN') ?? '').length > 20;

async function chamar(metodo: 'GET' | 'POST' | 'PUT', caminho: string, corpo?: unknown, idempotencia?: string): Promise<unknown> {
	const token = getSecret('MP_ACCESS_TOKEN');
	if (!token) throw new ErroMercadoPago('MP_ACCESS_TOKEN não configurado', 0);
	const resposta = await fetch(API + caminho, {
		method: metodo,
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
			...(idempotencia ? { 'X-Idempotency-Key': idempotencia } : {}),
		},
		body: corpo === undefined ? undefined : JSON.stringify(corpo),
		signal: AbortSignal.timeout(15_000),
	});
	const texto = await resposta.text();
	if (!resposta.ok) throw new ErroMercadoPago(`${metodo} ${caminho.split('?')[0]}: HTTP ${resposta.status} ${texto.slice(0, 300)}`, resposta.status);
	try {
		return texto ? JSON.parse(texto) : null;
	} catch {
		throw new ErroMercadoPago(`${metodo} ${caminho}: resposta não é JSON`, resposta.status);
	}
}

const exigir = <T>(v: T | null, oque: string): T => {
	if (!v) throw new ErroMercadoPago(`${oque}: resposta em formato inesperado`, 502);
	return v;
};

/**
 * Cobrança Pix (Orders API, `type: online`). Vale `minutos` (mínimo 30 do Mercado Pago). O e-mail do pagador é
 * obrigatório lá; o comprovante vai para ele.
 */
export async function criarPix(a: { ref: Referencia; valorCentavos: number; email: string; descricao: string; minutos: number; idempotencia?: string }): Promise<OrderMp> {
	const valor = centavosParaValor(a.valorCentavos);
	const json = await chamar(
		'POST',
		'/v1/orders',
		{
			type: 'online',
			processing_mode: 'automatic',
			external_reference: referencia(a.ref),
			total_amount: valor,
			description: a.descricao.slice(0, 150),
			payer: { email: a.email },
			transactions: {
				payments: [{ amount: valor, payment_method: { id: 'pix', type: 'bank_transfer' }, expiration_time: `PT${Math.max(30, a.minutos)}M` }],
			},
		},
		a.idempotencia ?? randomUUID(),
	);
	return exigir(lerOrder(json), 'criar Pix');
}

/**
 * Card payment (credit or debit) with the token from Mercado Pago's Payment Brick (Orders API, `type: online`).
 * Approved, refused or in review comes back in the order status; a 4xx means the card was not charged.
 */
export async function criarCartao(a: {
	ref: Referencia;
	valorCentavos: number;
	email: string;
	descricao: string;
	cartao: { metodoId: string; tipo: 'credit_card' | 'debit_card'; token: string; parcelas: number };
	identificacao?: { type: string; number: string };
}): Promise<OrderMp> {
	const valor = centavosParaValor(a.valorCentavos);
	const json = await chamar(
		'POST',
		'/v1/orders',
		{
			type: 'online',
			processing_mode: 'automatic',
			external_reference: referencia(a.ref),
			total_amount: valor,
			description: a.descricao.slice(0, 150),
			payer: { email: a.email, ...(a.identificacao ? { identification: a.identificacao } : {}) },
			transactions: {
				payments: [{ amount: valor, payment_method: { id: a.cartao.metodoId, type: a.cartao.tipo, token: a.cartao.token, installments: a.cartao.parcelas } }],
			},
		},
		randomUUID(),
	);
	return exigir(lerOrder(json), 'pagar com cartão');
}

/**
 * Checkout Pro preference for the "Mercado Pago" option of the Payment Brick (balance or cards saved in the
 * customer's Mercado Pago account). The customer pays on Mercado Pago and comes back to the order page; the
 * payment arrives as a `payment` notification with `metadata.canal = 'carteira'`. No boleto.
 */
export async function criarPreferencia(a: { ref: Referencia; valorCentavos: number; email: string; titulo: string; voltarPara: string; expiraEm: Date }): Promise<string> {
	const json = (await chamar('POST', '/checkout/preferences', {
		items: [{ id: referencia(a.ref), title: a.titulo.slice(0, 120), quantity: 1, unit_price: a.valorCentavos / 100, currency_id: 'BRL' }],
		external_reference: referencia(a.ref),
		payer: { email: a.email },
		back_urls: { success: a.voltarPara, failure: a.voltarPara, pending: a.voltarPara },
		auto_return: 'approved',
		metadata: { canal: 'carteira' },
		payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }] },
		expires: true,
		expiration_date_to: a.expiraEm.toISOString(),
	})) as { id?: unknown } | null;
	if (!json || typeof json.id !== 'string') throw new ErroMercadoPago('criar preferência: resposta em formato inesperado', 502);
	return json.id;
}

/** Full refund of a /v1/payments payment (Checkout Pro / Mercado Pago balance). */
export async function estornarPagamento(id: string, idempotencia: string) {
	await chamar('POST', `/v1/payments/${encodeURIComponent(id)}/refunds`, {}, idempotencia);
}

export async function buscarOrder(id: string): Promise<OrderMp> {
	return exigir(lerOrder(await chamar('GET', `/v1/orders/${encodeURIComponent(id)}`)), 'buscar order');
}

/** Devolve o valor inteiro (sem `transactions` = estorno total). */
export async function estornarOrder(id: string, idempotencia: string) {
	await chamar('POST', `/v1/orders/${encodeURIComponent(id)}/refund`, undefined, idempotencia);
}

/** Cancela um Pix ainda não pago (status created/action_required). */
export async function cancelarOrder(id: string) {
	await chamar('POST', `/v1/orders/${encodeURIComponent(id)}/cancel`, undefined, randomUUID());
}

/**
 * Card subscription without a plan. With `cardToken` (the Payment Brick's card token, checkout on the site) it is
 * created `authorized`: Mercado Pago charges the first month right away and then every month, notifying by webhook;
 * a refused card answers 4xx. Without it (`pending`) Mercado Pago returns the `init_point`, its own page to register
 * the card.
 */
export async function criarAssinaturaCartao(a: {
	ref: Referencia;
	valorCentavos: number;
	email: string;
	motivo: string;
	voltarPara: string;
	cardToken?: string;
	startDate?: Date;
}): Promise<AssinaturaMp> {
	const json = await chamar('POST', '/preapproval', {
		reason: a.motivo.slice(0, 150),
		external_reference: referencia(a.ref),
		payer_email: a.email,
		auto_recurring: {
			frequency: 1,
			frequency_type: 'months',
			transaction_amount: a.valorCentavos / 100,
			currency_id: 'BRL',
			...(a.startDate ? { start_date: a.startDate.toISOString() } : {}),
		},
		back_url: a.voltarPara,
		...(a.cardToken ? { card_token_id: a.cardToken, status: 'authorized' } : { status: 'pending' }),
	});
	return exigir(lerAssinatura(json), 'criar assinatura');
}

export async function buscarAssinatura(id: string): Promise<AssinaturaMp> {
	return exigir(lerAssinatura(await chamar('GET', `/preapproval/${encodeURIComponent(id)}`)), 'buscar assinatura');
}

/** New monthly amount of a card subscription (plan downgrade): the next charges use it. */
export async function alterarValorAssinaturaMp(id: string, valorCentavos: number) {
	await chamar('PUT', `/preapproval/${encodeURIComponent(id)}`, { auto_recurring: { transaction_amount: valorCentavos / 100, currency_id: 'BRL' } });
}

export async function cancelarAssinaturaMp(id: string) {
	await chamar('PUT', `/preapproval/${encodeURIComponent(id)}`, { status: 'cancelled' });
}

export async function buscarCobranca(id: string): Promise<CobrancaMp> {
	return exigir(lerCobranca(await chamar('GET', `/authorized_payments/${encodeURIComponent(id)}`)), 'buscar cobrança');
}

export async function buscarPagamento(id: string): Promise<PagamentoMp> {
	return exigir(lerPagamento(await chamar('GET', `/v1/payments/${encodeURIComponent(id)}`)), 'buscar pagamento');
}
