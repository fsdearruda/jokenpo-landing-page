import type { APIRoute } from 'astro';
import { COOKIE_SESSAO, encerrarSessao } from '../../../lib/sessao-membro';

export const prerender = false;

/** POST /api/membros/sair: ends the session and goes back to the plans page (plain form post, works without JS). */
export const POST: APIRoute = async ({ cookies, redirect }) => {
	await encerrarSessao(cookies.get(COOKIE_SESSAO)?.value).catch(() => {});
	cookies.delete(COOKIE_SESSAO, { path: '/' });
	return redirect('/membros', 303);
};
