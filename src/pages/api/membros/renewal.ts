import type { APIRoute } from 'astro';
import { activateCardRenewal } from '../../../lib/assinaturas';
import { handle, json, readJson } from '../../../lib/pdv';
import { membroDoCookie } from '../../../lib/sessao-http';

export const prerender = false;

/**
 * POST /api/membros/renewal: authorizes recurring monthly card charges for an active card member
 * whose discounted first month was paid separately. Body: `{ cartao: { token } }`.
 */
export const POST: APIRoute = async ({ request, cookies }) => {
	if (!request.headers.get('content-type')?.includes('application/json')) {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	}
	const body = (await readJson(request)) as { cartao?: { token?: unknown } } | null;
	const cardToken = typeof body?.cartao?.token === 'string' ? body.cartao.token : undefined;
	return handle(async () => activateCardRenewal(await membroDoCookie(cookies), cardToken));
};
