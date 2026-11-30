import { membershipCoupon, couponError, trimCouponCode } from '../../../lib/coupons';
import { lerDadosPagamento } from '../../../lib/pagamentos';
import type { APIRoute } from 'astro';
import { checkBotId } from 'botid/server';
import { assinar, planosDoSite } from '../../../lib/assinaturas';
import { cpfMatchesAccount, fillSignedInContact, signedInSubscriber } from '../../../lib/customer-account';
import { validarAssinatura } from '../../../lib/membros';
import { handle, json, readJson } from '../../../lib/pdv';
import { dentroDoLimite } from '../../../lib/pdv/limite';
import { sessaoDaRequisicao } from '../../../lib/sessao-http';
import { COOKIE_SESSAO, opcoesDoCookie } from '../../../lib/sessao-membro';

export const prerender = false;

/**
 * POST /api/membros: sign-up on the site. Body: `{ nivel, forma: 'CARTAO' | 'PIX', nome, cpf, email, telefone, aceite,
 * checkout?: true, cartao?: { token } }`. From the checkout page (`checkout`): card is authorized with the Payment
 * Brick's token (refused = 402 PAGAMENTO_RECUSADO) and answers `{ redirecionar }` (the account page); Pix answers
 * `{ redirecionar, pix }` with the first month's code to show. Without `checkout` (legacy): `{ redirecionar }` to Mercado
 * Pago's card page or the account page. The answer opens the member session. `{ jaMembro: true }`: the access link went
 * to the registered e-mail. Invalid data: 400 with `detalhes.campo`.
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
	// Signed in with a store account: the subscription uses that account's e-mail (and its saved contact when the form
	// left it out) and must carry its CPF.
	let signedIn;
	try {
		signedIn = await signedInSubscriber(await sessaoDaRequisicao(cookies));
		if (signedIn) await fillSignedInContact(body, signedIn.email);
	} catch {
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível concluir a assinatura. Tente novamente.' } }, 503);
	}
	const v = validarAssinatura(body, planos);
	if (!v.ok) return json({ erro: { codigo: 'DADOS_INVALIDOS', mensagem: v.mensagem, detalhes: { campo: v.campo } } }, 400);
	try {
		if (signedIn) {
			if (!(await cpfMatchesAccount(signedIn.email, v.dados.cpf))) {
				return json({ erro: { codigo: 'DADOS_INVALIDOS', mensagem: 'Este CPF não é o do seu cadastro na loja. Use o CPF da sua conta.', detalhes: { campo: 'cpf' } } }, 400);
			}
		}
	} catch {
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível concluir a assinatura. Tente novamente.' } }, 503);
	}
	const b = body as { checkout?: unknown; coupon?: unknown; firstPayment?: unknown; cartao?: { token?: unknown } } | null;
	const pagamento = b?.checkout === true ? { cardToken: typeof b.cartao?.token === 'string' ? b.cartao.token : undefined } : undefined;
	return handle(async () => {
		const rawCoupon = trimCouponCode(b?.coupon);
		const coupon = rawCoupon ? await membershipCoupon(signedIn?.email, v.dados.cpf, rawCoupon) : undefined;
		const firstPayment = coupon && v.dados.forma === 'CARTAO' ? lerDadosPagamento(b?.firstPayment) : null;
		if (coupon && (!pagamento || (v.dados.forma === 'CARTAO' && firstPayment?.meio !== 'credit_card'))) {
			throw couponError('Escolha uma forma de pagamento válida para usar o cupom.');
		}
		const resultado = await assinar(v.dados, pagamento, coupon && {
			...coupon, firstPayment: firstPayment?.meio === 'credit_card' ? firstPayment : undefined,
		});
		if ('jaMembro' in resultado) return resultado;
		// A visitor without an account gets a session limited to this subscription (see sessao-membro.ts); a signed-in
		// one keeps their full session, which already sees every subscription of their e-mail.
		if (!signedIn) {
			cookies.set(COOKIE_SESSAO, resultado.sessao.valor, opcoesDoCookie(resultado.sessao.expira));
		}
		return { redirecionar: resultado.redirecionar, ...(resultado.pix ? { pix: resultado.pix } : {}) };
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
