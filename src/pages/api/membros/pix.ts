import type { APIRoute } from 'astro';
import { pixDaMensalidade } from '../../../lib/assinaturas';
import { handle, readJson } from '../../../lib/pdv';

export const prerender = false;

/** POST /api/membros/pix — creates (or returns the open) monthly Pix. Body: `{ id, t }` (the "my subscription" link). */
export const POST: APIRoute = async ({ request }) => {
	const body = (await readJson(request)) as { id?: unknown; t?: unknown } | null;
	return handle(() => pixDaMensalidade(String(body?.id ?? ''), String(body?.t ?? '')));
};
