import type { APIRoute } from 'astro';
import { cancelarAssinatura } from '../../../lib/assinaturas';
import { handle } from '../../../lib/pdv';
import { membroDoCookie } from '../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/cancelar: the signed-in member cancels their subscription. */
export const POST: APIRoute = ({ cookies }) =>
	handle(async () => {
		const membro = await membroDoCookie(cookies);
		return cancelarAssinatura(membro);
	});
