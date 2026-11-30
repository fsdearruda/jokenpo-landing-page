import type { APIRoute } from 'astro';
import { COOKIE_SESSAO, encerrarSessao } from '../../../lib/sessao-membro';

export const prerender = false;

/**
 * POST /api/membros/sair: ends the session and goes back to the plans page, or to the checkout with `?voltar=finalizar`
 * (plain form post, works without JS).
 */
export const POST: APIRoute = async ({ cookies, redirect, url }) => {
	await encerrarSessao(cookies.get(COOKIE_SESSAO)?.value).catch(() => {});
	cookies.delete(COOKIE_SESSAO, { path: '/' });
	return redirect(url.searchParams.get('voltar') === 'finalizar' ? '/loja/finalizar' : '/membros', 303);
};
