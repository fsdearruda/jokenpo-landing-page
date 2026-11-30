import type { APIRoute } from 'astro';
import { checkBotId } from 'botid/server';
import { assinar, planosDoSite } from '../../../lib/assinaturas';
import { cpfMatchesAccount, signedInSubscriber } from '../../../lib/customer-account';
import { validarAssinatura } from '../../../lib/membros';
import { handle, json, readJson } from '../../../lib/pdv';
import { dentroDoLimite } from '../../../lib/pdv/limite';
import { sessaoDaRequisicao } from '../../../lib/sessao-http';
import { COOKIE_SESSAO, opcoesDoCookie } from '../../../lib/sessao-membro';

export const prerender = false;

/**
 * POST /api/membros — assinatura pelo site. Corpo: `{ nivel, forma: 'CARTAO' | 'PIX', nome, cpf, email, telefone, aceite }`.
 * Responde `{ redirecionar }` (página do Mercado Pago para o cartão, ou a página da assinatura com o Pix; a resposta
 * já abre a sessão do membro) ou `{ jaMembro: true }` (o link de acesso foi para o e-mail cadastrado). Dado inválido: 400 com `detalhes.campo`.
 */
export const POST: APIRoute = async ({ request, clientAddress, cookies }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* sem IP */
	}
	if (await ehRobo(request)) return json({ erro: { codigo: 'ACESSO_NEGADO', mensagem: 'Falha na verificação de segurança. Recarregue a página e tente novamente.' } }, 403);
	if (!(await dentroDoLimite(ip).catch(() => true))) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitas tentativas seguidas. Aguarde alguns minutos.' } }, 429);
	}
	if (!request.headers.get('content-type')?.includes('application/json')) return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	const body = await readJson(request);
	let planos;
	try {
		({ planos } = await planosDoSite());
	} catch {
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível concluir a assinatura. Tente novamente.' } }, 503);
	}
	const v = validarAssinatura(body, planos);
	if (!v.ok) return json({ erro: { codigo: 'DADOS_INVALIDOS', mensagem: v.mensagem, detalhes: { campo: v.campo } } }, 400);
	// Signed in with a store account: the subscription uses that account's e-mail and must carry its CPF.
	let signedIn;
	try {
		signedIn = await signedInSubscriber(await sessaoDaRequisicao(cookies));
		if (signedIn) {
			v.dados.email = signedIn.email;
			if (!(await cpfMatchesAccount(signedIn.email, v.dados.cpf))) {
				return json({ erro: { codigo: 'DADOS_INVALIDOS', mensagem: 'Este CPF não é o do seu cadastro na loja. Use o CPF da sua conta.', detalhes: { campo: 'cpf' } } }, 400);
			}
		}
	} catch {
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível concluir a assinatura. Tente novamente.' } }, 503);
	}
	return handle(async () => {
		const resultado = await assinar(v.dados);
		if ('jaMembro' in resultado) return resultado;
		// A visitor without an account gets a session limited to this subscription (see sessao-membro.ts); a signed-in
		// one keeps their full session, which already sees every subscription of their e-mail.
		if (!signedIn) cookies.set(COOKIE_SESSAO, resultado.sessao.valor, opcoesDoCookie(resultado.sessao.expira));
		return { redirecionar: resultado.redirecionar };
	});
};

/** BotID da Vercel (a página /membros registra esta rota). Fora da Vercel/em dev responde humano. */
async function ehRobo(request: Request) {
	try {
		const { isBot } = await checkBotId({ advancedOptions: { headers: Object.fromEntries(request.headers) } });
		return isBot;
	} catch {
		return false;
	}
}
