import type { APIRoute } from 'astro';
import { trocarPlano } from '../../../lib/assinaturas';
import { handle, json, readJson } from '../../../lib/pdv';
import { membroDoCookie } from '../../../lib/sessao-http';

export const prerender = false;

/**
 * POST /api/membros/trocar: plan change of the signed-in member. Body: `{ nivel, forma?, cartao?: { token } }`.
 * Same plan = undo a pending change; smaller plan = from the next renewal (`{ ok: true }`); bigger plan = paid now with
 * the subscription's method: card answers `{ redirecionar }` (the account page), Pix `{ pix }` with the code to pay.
 * Refused card: 402 PAGAMENTO_RECUSADO.
 */
export const POST: APIRoute = async ({ request, cookies }) => {
	if (!request.headers.get('content-type')?.includes('application/json')) return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	const body = (await readJson(request)) as { nivel?: unknown; forma?: unknown; cartao?: { token?: unknown } } | null;
	const nivel = Number(body?.nivel);
	const forma = body?.forma === 'CARTAO' || body?.forma === 'PIX' ? body.forma : undefined;
	const cardToken = typeof body?.cartao?.token === 'string' ? body.cartao.token : undefined;
	return handle(async () => trocarPlano(await membroDoCookie(cookies), nivel, forma ? { forma, cardToken } : undefined));
};
