import type { APIRoute } from 'astro';
import { membroDaSessao } from '../../../lib/assinaturas';
import { accountContact, maskEmail, maskPhone, signedInSubscriber } from '../../../lib/customer-account';
import { json } from '../../../lib/pdv';
import { sessaoDaRequisicao } from '../../../lib/sessao-http';

export const prerender = false;

/**
 * GET /api/membros/sessao: who is signed in, for the cached pages that adapt in the browser (checkout, /membros).
 * `{ cliente: { firstName, email, maskedEmail, contato: { nome, telefone (masked) } | null } | null, membro: { nivel, status } | null }`.
 * Never cached.
 */
export const GET: APIRoute = async ({ cookies }) => {
	let cliente = null;
	let membro = null;
	let status = 200;
	try {
		const sessao = await sessaoDaRequisicao(cookies);
		const subscriber = await signedInSubscriber(sessao);
		if (subscriber) {
			// contact for the one-tap checkout: name, and the phone masked (the server fills in the full one)
			const contact = await accountContact(subscriber.email);
			cliente = {
				...subscriber,
				maskedEmail: maskEmail(subscriber.email),
				contato: contact ? { nome: contact.nome, telefone: maskPhone(contact.telefone) } : null,
			};
		}
		const member = sessao ? await membroDaSessao(sessao) : null;
		if (member) membro = { nivel: member.nivel, status: member.status };
	} catch (error) {
		status = 503;
		console.error('[membros] session lookup failed', error instanceof Error ? error.message : error);
	}
	const response = json({ cliente, membro }, status);
	response.headers.set('Cache-Control', 'private, no-store');
	return response;
};
