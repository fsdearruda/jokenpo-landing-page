import type { APIRoute } from 'astro';
import { COOKIE_SESSAO, encerrarSessao } from '../../../lib/sessao-membro';

export const prerender = false;

/**
 * POST /api/membros/sair: ends the session and goes back to the plans page, or to the checkout with `?voltar=finalizar` (`?voltar=assinar&plano=N` for a plan)
 * (plain form post, works without JS).
 */
export const POST: APIRoute = async ({ cookies, redirect, url }) => {
	await encerrarSessao(cookies.get(COOKIE_SESSAO)?.value).catch(() => {});
	cookies.delete(COOKIE_SESSAO, { path: '/' });
	const voltar = url.searchParams.get('voltar');
	const plan = url.searchParams.get('plano');
	if (voltar === 'finalizar') return redirect('/loja/finalizar', 303);
	if (voltar === 'assinar' && /^[1-9]$/.test(plan ?? '')) return redirect(`/membros/assinar?plano=${plan}`, 303);
	return redirect('/membros', 303);
};
