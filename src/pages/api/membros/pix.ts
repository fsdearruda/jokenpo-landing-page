import type { APIRoute } from 'astro';
import { pixDaMensalidade } from '../../../lib/assinaturas';
import { handle } from '../../../lib/pdv';
import { membroDoCookie } from '../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/pix: creates (or returns the open) monthly Pix of the signed-in member. */
export const POST: APIRoute = ({ cookies }) =>
	handle(async () => pixDaMensalidade(await membroDoCookie(cookies)));
