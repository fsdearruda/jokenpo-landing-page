import type { APIRoute } from 'astro';
import { json } from '../../../../lib/pdv';
import { PdvError } from '../../../../lib/pdv/types';
import { cancelReservation } from '../../../../lib/reservations';
import { guardCustomerPost, sessaoDaRequisicao } from '../../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/reservas/cancelar: cancels a pending or confirmed reservation owned by the session. */
export const POST: APIRoute = async ({ cookies, request, clientAddress }) => {
	const sessao = await sessaoDaRequisicao(cookies);
	if (!sessao) return json({ erro: { codigo: 'NAO_AUTORIZADO', mensagem: 'Entre novamente para continuar.' } }, 401);

	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* no IP */
	}
	const guarded = await guardCustomerPost(request, ip, 'reserva');
	if (guarded instanceof Response) return guarded;

	try {
		await cancelReservation(sessao, guarded.body.id);
		return json({ ok: true });
	} catch (error) {
		if (error instanceof PdvError) return json({ erro: { codigo: error.code, mensagem: error.message } }, error.status);
		console.error('[reservas] cancel failed', error instanceof Error ? error.message : error);
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível cancelar a reserva agora.' } }, 503);
	}
};
