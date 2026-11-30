import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { centavosParaValor, lerAviso, lerCobranca, lerOrder, lerReferencia, orderEncerrada, orderPaga, referencia, valorParaCentavos, webhookAssinado } from './regras';

const UUID = '8a0c6f1e-0000-4000-8000-000000000001';

describe('valores', () => {
	it('centavos ↔ texto do Mercado Pago', () => {
		expect(centavosParaValor(4750)).toBe('47.50');
		expect(centavosParaValor(5)).toBe('0.05');
		expect(valorParaCentavos('47.50')).toBe(4750);
		expect(valorParaCentavos(47.5)).toBe(4750);
		expect(valorParaCentavos('0.29')).toBe(29); // sem erro de ponto flutuante
		expect(valorParaCentavos('abc')).toBeNull();
		expect(valorParaCentavos(-1)).toBeNull();
	});
});

describe('referência externa', () => {
	it('ida e volta', () => {
		expect(referencia({ tipo: 'PEDIDO', id: UUID })).toBe(`ped-${UUID}`);
		expect(lerReferencia(`mem-${UUID}`)).toEqual({ tipo: 'ASSINATURA', id: UUID });
		expect(lerReferencia('ped-123')).toBeNull();
		expect(lerReferencia(undefined)).toBeNull();
	});
});

const orderPix = (sobre: Record<string, unknown> = {}) => ({
	id: 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3',
	type: 'online',
	external_reference: `ped-${UUID}`,
	total_amount: '47.50',
	status: 'action_required',
	status_detail: 'waiting_transfer',
	transactions: {
		payments: [
			{
				id: 'PAY01JQ4S4KY8HWQ6NA5PXB65B3D3',
				amount: '47.50',
				status: 'action_required',
				date_of_expiration: '2026-11-28T15:30:00.000-03:00',
				payment_method: { id: 'pix', type: 'bank_transfer', qr_code: '00020126...', qr_code_base64: 'iVBORw0KGgo=', ticket_url: 'https://www.mercadopago.com.br/payments/1/ticket' },
			},
		],
	},
	...sobre,
});

describe('order do Pix', () => {
	it('lê QR, referência e valor', () => {
		const o = lerOrder(orderPix())!;
		expect(o.referencia).toEqual({ tipo: 'PEDIDO', id: UUID });
		expect(o.totalCentavos).toBe(4750);
		expect(o.pagamento).toMatchObject({ id: 'PAY01JQ4S4KY8HWQ6NA5PXB65B3D3', qrCode: '00020126...', qrCodeBase64: 'iVBORw0KGgo=' });
		expect(orderPaga(o)).toBe(false);
		expect(orderEncerrada(o)).toBe(false);
	});
	it('paga e expirada', () => {
		expect(orderPaga(lerOrder(orderPix({ status: 'processed', status_detail: 'accredited', total_paid_amount: '47.50' }))!)).toBe(true);
		expect(orderEncerrada(lerOrder(orderPix({ status: 'expired', status_detail: 'expired' }))!)).toBe(true);
	});
	it('formato estranho vira null', () => {
		expect(lerOrder({ status: 'processed' })).toBeNull();
		expect(lerOrder('x')).toBeNull();
	});
});

describe('webhook', () => {
	const segredo = 'segredo-da-aplicacao';
	const assinar = (manifesto: string) => createHmac('sha256', segredo).update(manifesto).digest('hex');
	it('aceita a assinatura certa (data.id em minúsculas)', () => {
		const v1 = assinar('id:ord01jq4s4ky8hwq6na5pxb65b3d3;request-id:abc-123;ts:1704908010;');
		expect(webhookAssinado({ assinatura: `ts=1704908010,v1=${v1}`, requestId: 'abc-123', dataId: 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3', segredo })).toBe(true);
	});
	it('recusa assinatura errada, sem segredo ou sem cabeçalho', () => {
		const v1 = assinar('id:1;request-id:abc;ts:1;');
		expect(webhookAssinado({ assinatura: `ts=1,v1=${v1}`, requestId: 'abc', dataId: '2', segredo })).toBe(false);
		expect(webhookAssinado({ assinatura: `ts=1,v1=${v1}`, requestId: 'abc', dataId: '1', segredo: '' })).toBe(false);
		expect(webhookAssinado({ assinatura: null, requestId: 'abc', dataId: '1', segredo })).toBe(false);
	});
	it('lê o aviso do corpo ou da query', () => {
		expect(lerAviso(new URL('https://x/w'), { type: 'order', action: 'order.processed', data: { id: 'ORD01' } })).toEqual({ tipo: 'order', id: 'ORD01' });
		expect(lerAviso(new URL('https://x/w?type=subscription_preapproval&data.id=2c93'), {})).toEqual({ tipo: 'subscription_preapproval', id: '2c93' });
		expect(lerAviso(new URL('https://x/w'), { type: 'subscription_authorized_payment', data: { id: 6114264375 } })).toEqual({ tipo: 'subscription_authorized_payment', id: '6114264375' });
		expect(lerAviso(new URL('https://x/w'), { type: 'order', data: { id: '../x' } })).toBeNull();
	});
});

describe('cobrança da assinatura', () => {
	it('lê o pagamento da cobrança mensal', () => {
		expect(lerCobranca({ id: 6114264375, preapproval_id: '2c938084', transaction_amount: 180, payment: { id: 1325000000, status: 'approved' } })).toEqual({
			id: '6114264375', assinaturaId: '2c938084', pagamentoId: '1325000000', pagamentoStatus: 'approved', valorCentavos: 18000,
		});
	});
});
