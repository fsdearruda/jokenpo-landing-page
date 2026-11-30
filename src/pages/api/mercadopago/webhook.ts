import type { APIRoute } from 'astro';
import { getSecret } from 'astro:env/server';
import { json, readJson } from '../../../lib/pdv';
import { estornarPendentes, processarAssinaturaMp, processarCobrancaMp, processarOrder, processarPagamentoMp } from '../../../lib/pagamentos';
import { buscarOrder, mercadoPagoConfigurado } from '../../../lib/mp/cliente';
import { lerAviso, webhookAssinado } from '../../../lib/mp/regras';

export const prerender = false;

/**
 * POST /api/mercadopago/webhook — avisos do Mercado Pago (Suas integrações → Webhooks, eventos "Order (Mercado
 * Pago)", "Pagamentos" e "Planos e assinaturas"). O aviso só diz o que mudou: o site consulta o Mercado Pago e decide por lá.
 * Com MP_WEBHOOK_SECRET definido, aviso sem assinatura válida recebe 401. Erro ao processar = 500 (o Mercado Pago
 * tenta de novo); aviso que não é do site (ex.: maquininha do PDV) = 200.
 */
export const POST: APIRoute = async ({ request, url }) => {
	const corpo = await readJson(request, 16_384);
	const aviso = lerAviso(url, corpo);
	if (!aviso) return json({ ok: true, ignorado: 'formato' });
	const segredo = getSecret('MP_WEBHOOK_SECRET');
	if (segredo && !webhookAssinado({ assinatura: request.headers.get('x-signature'), requestId: request.headers.get('x-request-id'), dataId: aviso.id, segredo })) {
		return json({ erro: { codigo: 'ASSINATURA_INVALIDA' } }, 401);
	}
	if (!mercadoPagoConfigurado()) return json({ ok: true, ignorado: 'desligado' });
	try {
		let resultado: string;
		if (aviso.tipo === 'order') resultado = await processarOrder(await buscarOrder(aviso.id));
		else if (aviso.tipo === 'subscription_preapproval') resultado = await processarAssinaturaMp(aviso.id);
		else if (aviso.tipo === 'subscription_authorized_payment') resultado = await processarCobrancaMp(aviso.id);
		// Checkout Pro payment (Mercado Pago balance in the checkout); other payments are ignored there
		else if (aviso.tipo === 'payment') resultado = await processarPagamentoMp(aviso.id);
		else resultado = 'IGNORADO';
		// payment that cannot stand (wrong amount, cancelled subscription): refund right away
		if (resultado === 'ESTORNAR') await estornarPendentes().catch(() => null);
		return json({ ok: true, resultado });
	} catch (error) {
		console.error('[mercadopago] aviso falhou', aviso.tipo, aviso.id, error instanceof Error ? error.message : error);
		return json({ erro: { codigo: 'ERRO_INTERNO' } }, 500);
	}
};
