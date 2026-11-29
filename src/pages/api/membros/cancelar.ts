import type { APIRoute } from 'astro';
import { cancelarPeloLink } from '../../../lib/assinaturas';
import { handle, readJson } from '../../../lib/pdv';

export const prerender = false;

/** POST /api/membros/cancelar — o membro cancela pelo link "minha assinatura". Corpo: `{ id, t }`. */
export const POST: APIRoute = async ({ request }) => {
	const body = (await readJson(request)) as { id?: unknown; t?: unknown } | null;
	return handle(() => cancelarPeloLink(String(body?.id ?? ''), String(body?.t ?? '')));
};
