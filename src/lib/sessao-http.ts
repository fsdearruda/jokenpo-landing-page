import type { AstroCookies } from 'astro';
import { membroDaSessao, type Membro } from './assinaturas';
import { PdvError } from './pdv/types';
import { COOKIE_SESSAO, sessaoDoCookie, type Sessao } from './sessao-membro';

/** Session of the request (cookie), or null. */
export const sessaoDaRequisicao = (cookies: AstroCookies): Promise<Sessao | null> => sessaoDoCookie(cookies.get(COOKIE_SESSAO)?.value);

/** The signed-in member's subscription, or a 401/404 error for the API routes. */
export async function membroDoCookie(cookies: AstroCookies): Promise<Membro> {
	const sessao = await sessaoDaRequisicao(cookies);
	if (!sessao) throw new PdvError('NAO_AUTORIZADO', 'Entre novamente para continuar.', 401);
	const membro = await membroDaSessao(sessao);
	if (!membro) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Assinatura não encontrada.', 404);
	return membro;
}
