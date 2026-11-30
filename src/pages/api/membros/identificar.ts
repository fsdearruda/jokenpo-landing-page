import type { APIRoute } from 'astro';
import { identifyByCpf } from '../../../lib/customer-account';
import { json } from '../../../lib/pdv';
import { PdvError } from '../../../lib/pdv/types';
import { guardCustomerPost } from '../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/identificar: looks up a customer by CPF (sends link, asks for email, or triggers signup). */
export const POST: APIRoute = async ({ request, clientAddress }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* no IP */
	}
	const guarded = await guardCustomerPost(request, ip, 'login');
	if (guarded instanceof Response) return guarded;
	try {
		return json(await identifyByCpf(guarded.body.cpf));
	} catch (error) {
		if (error instanceof PdvError) return json({ erro: { codigo: error.code, mensagem: error.message } }, error.status);
		console.error('[membros] identify by CPF failed', error instanceof Error ? error.message : error);
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível consultar agora. Tente novamente.' } }, 503);
	}
};
