import type { APIRoute } from 'astro';
import { checkBotId } from 'botid/server';
import { json, readJson } from '../../../lib/pdv';
import { dentroDoLimite } from '../../../lib/pdv/limite';
import { emailValido, normalizarEmail, pedirLinkDeLogin } from '../../../lib/sessao-membro';

export const prerender = false;

/**
 * POST /api/membros/entrar: sends the access link. Body: `{ email }`. Answers `{ ok: true }` whether or not the e-mail
 * belongs to a member (no hint about who has an account). Invalid e-mail: 400.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* no IP */
	}
	if (await ehRobo(request)) return json({ erro: { codigo: 'ACESSO_NEGADO', mensagem: 'Falha na verificação de segurança. Recarregue a página e tente novamente.' } }, 403);
	if (!(await dentroDoLimite(ip, Date.now(), 'login').catch(() => true))) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitas tentativas. Aguarde alguns minutos.' } }, 429);
	}
	if (!request.headers.get('content-type')?.includes('application/json')) return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	const body = (await readJson(request)) as { email?: unknown } | null;
	const email = normalizarEmail(body?.email);
	if (!emailValido(email)) return json({ erro: { codigo: 'DADOS_INVALIDOS', mensagem: 'Digite um e-mail válido.', detalhes: { campo: 'email' } } }, 400);
	try {
		await pedirLinkDeLogin(email);
	} catch (error) {
		console.error('[membros] pedido de link falhou', error instanceof Error ? error.message : error);
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível enviar. Tente novamente.' } }, 503);
	}
	return json({ ok: true });
};

async function ehRobo(request: Request) {
	try {
		const { isBot } = await checkBotId({ advancedOptions: { headers: Object.fromEntries(request.headers) } });
		return isBot;
	} catch {
		return false;
	}
}
