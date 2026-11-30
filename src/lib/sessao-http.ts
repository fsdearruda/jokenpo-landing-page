import type { AstroCookies } from 'astro';
import { checkBotId } from 'botid/server';
import { membroDaSessao, type Membro } from './assinaturas';
import { json, readJson } from './pdv';
import { dentroDoLimite } from './pdv/limite';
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

/** Shared BotId + per-IP rate limit + JSON body guard for member/customer POST endpoints. */
export async function guardCustomerPost(
	request: Request,
	clientAddress: string | undefined,
	scope: string,
): Promise<{ body: Record<string, unknown> } | Response> {
	try {
		const { isBot } = await checkBotId({ advancedOptions: { headers: Object.fromEntries(request.headers) } });
		if (isBot) {
			return json({ erro: { codigo: 'ACESSO_NEGADO', mensagem: 'Falha na verificação de segurança. Recarregue a página e tente novamente.' } }, 403);
		}
	} catch {
		/* Ignore BotId verification errors outside Vercel */
	}
	if (!(await dentroDoLimite(clientAddress, Date.now(), scope).catch(() => true))) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitas tentativas. Aguarde alguns minutos.' } }, 429);
	}
	if (!request.headers.get('content-type')?.includes('application/json')) {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	}
	const parsed = await readJson(request);
	if (!parsed || typeof parsed !== 'object') {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Corpo JSON inválido.' } }, 400);
	}
	return { body: parsed as Record<string, unknown> };
}
