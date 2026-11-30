import type { APIRoute } from 'astro';
import { maskEmail, signedInSubscriber } from '../../../lib/customer-account';
import { json } from '../../../lib/pdv';
import { sessaoDaRequisicao } from '../../../lib/sessao-http';

export const prerender = false;

/**
 * GET /api/membros/sessao: who is signed in, for the subscription form on /membros (that page is cached, so it asks
 * from the browser). `{ cliente: { firstName, email, maskedEmail } }` or `{ cliente: null }`. Never cached.
 */
export const GET: APIRoute = async ({ cookies }) => {
	let cliente = null;
	try {
		const subscriber = await signedInSubscriber(await sessaoDaRequisicao(cookies));
		if (subscriber) cliente = { ...subscriber, maskedEmail: maskEmail(subscriber.email) };
	} catch (error) {
		console.error('[membros] session lookup failed', error instanceof Error ? error.message : error);
	}
	const response = json({ cliente });
	response.headers.set('Cache-Control', 'private, no-store');
	return response;
};
