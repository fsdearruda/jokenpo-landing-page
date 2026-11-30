import type { APIRoute } from 'astro';
import { requestCustomerSignup } from '../../../lib/customer-account';
import { json } from '../../../lib/pdv';
import { PdvError } from '../../../lib/pdv/types';
import { guardCustomerPost } from '../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/cadastrar: validates full customer signup and sends a verification magic link. */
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
		await requestCustomerSignup({
			nome: guarded.body.nome,
			cpf: guarded.body.cpf,
			email: guarded.body.email,
			telefone: guarded.body.telefone,
		});
		return json({ ok: true });
	} catch (error) {
		if (error instanceof PdvError) return json({ erro: { codigo: error.code, mensagem: error.message } }, error.status);
		console.error('[membros] customer signup failed', error instanceof Error ? error.message : error);
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível enviar o link agora. Tente novamente.' } }, 503);
	}
};
