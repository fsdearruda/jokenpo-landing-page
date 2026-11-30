import type { APIRoute } from 'astro';
import { handle } from '../../../lib/pdv';
import { estadoDoPix } from '../../../lib/pagamentos';
import { membroDoCookie } from '../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/estado: subscription status and the latest Pix (the account page polls it while a code is on screen). */
export const POST: APIRoute = ({ cookies }) =>
	handle(async () => {
		const membro = await membroDoCookie(cookies);
		return { membro: { status: membro.status, pagoAte: membro.pagoAte }, pix: await estadoDoPix({ membroId: membro.id }) };
	});
