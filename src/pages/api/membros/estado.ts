import type { APIRoute } from 'astro';
import { membroPeloLink } from '../../../lib/assinaturas';
import { estadoDoPix } from '../../../lib/pagamentos';
import { handle, json, readJson } from '../../../lib/pdv';

export const prerender = false;

/**
 * POST /api/membros/estado — subscription status and the latest Pix (the account page polls it while a code is on
 * screen). Body: `{ id, t }`. POST so the link secret never shows up in a URL or access log.
 */
export const POST: APIRoute = async ({ request }) => {
	const body = (await readJson(request)) as { id?: unknown; t?: unknown } | null;
	const member = await membroPeloLink(String(body?.id ?? ''), String(body?.t ?? '')).catch(() => null);
	if (!member) return json({ erro: { codigo: 'PEDIDO_NAO_ENCONTRADO', mensagem: 'Link inválido.' } }, 404);
	return handle(async () => ({ membro: { status: member.status, pagoAte: member.pagoAte }, pix: await estadoDoPix({ membroId: member.id }) }));
};
