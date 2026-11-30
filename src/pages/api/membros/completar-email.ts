import type { APIRoute } from 'astro';
import { requestEmailCompletion } from '../../../lib/customer-account';
import { json } from '../../../lib/pdv';
import { PdvError } from '../../../lib/pdv/types';
import { guardCustomerPost } from '../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/completar-email: verifies phone last-4 (when present) and mails a verification link. */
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
		await requestEmailCompletion({
			cpf: guarded.body.cpf,
			email: guarded.body.email,
			phoneLast4: guarded.body.phoneLast4,
		});
		return json({ ok: true });
	} catch (error) {
		if (error instanceof PdvError) return json({ erro: { codigo: error.code, mensagem: error.message } }, error.status);
		console.error('[membros] email completion failed', error instanceof Error ? error.message : error);
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível enviar o link agora. Tente novamente.' } }, 503);
	}
};
