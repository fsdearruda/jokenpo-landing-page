import type { APIRoute } from 'astro';
import { handle, json, readJson } from '../../../../../lib/pdv';
import { lerDadosPagamento, pagarPedido } from '../../../../../lib/pagamentos';
import { dentroDoLimite } from '../../../../../lib/pdv/limite';

export const prerender = false;

/**
 * POST /api/pdv/pedidos/:id/pagamento — pays a checkout order with what Mercado Pago's Payment Brick sent
 * (`{ selectedPaymentMethod, formData }`): Pix (answers with the QR code) or credit/debit card (answers approved,
 * refused or in review). The amount always comes from the order.
 */
export const POST: APIRoute = async ({ params, request, clientAddress }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* no client IP */
	}
	if (!(await dentroDoLimite(ip).catch(() => true))) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitas tentativas seguidas. Aguarde alguns minutos.' } }, 429);
	}
	const dados = lerDadosPagamento(await readJson(request, 8192));
	if (!dados) return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Forma de pagamento inválida. Escolha outra opção.' } }, 400);
	return handle(() => pagarPedido(params.id ?? '', dados));
};
