import type { APIRoute } from 'astro';
import { membroDaSessao } from '../../../lib/assinaturas';
import { maskEmail, signedInSubscriber } from '../../../lib/customer-account';
import { json } from '../../../lib/pdv';
import { sessaoDaRequisicao } from '../../../lib/sessao-http';

export const prerender = false;

/**
 * GET /api/membros/sessao: who is signed in, for the cached pages that adapt in the browser (checkout, /membros).
 * `{ cliente: { firstName, email, maskedEmail } | null, membro: { nivel, status } | null }`. Never cached.
 */
export const GET: APIRoute = async ({ cookies }) => {
	let cliente = null;
	let membro = null;
	try {
		const sessao = await sessaoDaRequisicao(cookies);
		const subscriber = await signedInSubscriber(sessao);
		if (subscriber) cliente = { ...subscriber, maskedEmail: maskEmail(subscriber.email) };
		const member = sessao ? await membroDaSessao(sessao) : null;
		if (member) membro = { nivel: member.nivel, status: member.status };
	} catch (error) {
		console.error('[membros] session lookup failed', error instanceof Error ? error.message : error);
	}
	const response = json({ cliente, membro });
	response.headers.set('Cache-Control', 'private, no-store');
	return response;
};
