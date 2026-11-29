import type { APIRoute } from 'astro';
import { membroPeloLink, pixDaMensalidade } from '../../../lib/assinaturas';
import { estadoDoPix } from '../../../lib/pagamentos';
import { handle, json, readJson } from '../../../lib/pdv';

export const prerender = false;

/** POST /api/membros/pix — gera o Pix da mensalidade. Corpo: `{ id, t }` (o link "minha assinatura"). */
export const POST: APIRoute = async ({ request }) => {
	const body = (await readJson(request)) as { id?: unknown; t?: unknown } | null;
	return handle(() => pixDaMensalidade(String(body?.id ?? ''), String(body?.t ?? '')));
};

/** GET /api/membros/pix?id=&t= — situação da assinatura e do último Pix (a página consulta enquanto mostra o QR). */
export const GET: APIRoute = async ({ url }) => {
	const m = await membroPeloLink(url.searchParams.get('id'), url.searchParams.get('t')).catch(() => null);
	if (!m) return json({ erro: { codigo: 'PEDIDO_NAO_ENCONTRADO', mensagem: 'Link inválido.' } }, 404);
	return handle(async () => ({ membro: { status: m.status, pagoAte: m.pagoAte }, pix: await estadoDoPix({ membroId: m.id }) }));
};
