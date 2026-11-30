import { couponTotal } from '../../../lib/pdv/sync';
import { membershipCoupon, trimCouponCode } from '../../../lib/coupons';
import { PdvError } from '../../../lib/pdv/types';
import type { APIRoute } from 'astro';
import { planosDoSite, verificarCadastro } from '../../../lib/assinaturas';
import { cpfMatchesAccount, fillSignedInContact, signedInSubscriber } from '../../../lib/customer-account';
import { validarAssinatura } from '../../../lib/membros';
import { json, readJson } from '../../../lib/pdv';
import { dentroDoLimite } from '../../../lib/pdv/limite';
import { sessaoDaRequisicao } from '../../../lib/sessao-http';

export const prerender = false;

/**
 * POST /api/membros/validar: the checkout's first step for a plan (contact details), before the payment form shows.
 * Body: `{ nivel, nome, cpf, email, telefone, aceite }`. Answers `{ ok: true }`, `{ jaMembro: true }` (that CPF has an
 * active subscription; the access link went to the registered e-mail) or 400 with `detalhes.campo`. Saves nothing.
 */
export const POST: APIRoute = async ({ request, clientAddress, cookies }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* no IP */
	}
	if (!(await dentroDoLimite(ip).catch(() => true))) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitas tentativas seguidas. Aguarde alguns minutos.' } }, 429);
	}
	if (!request.headers.get('content-type')?.includes('application/json')) return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	const body = await readJson(request);
	try {
		const { planos, assinaturaOnline } = await planosDoSite();
		if (!assinaturaOnline) return json({ erro: { codigo: 'STATUS_INVALIDO', mensagem: 'A assinatura pelo site está pausada. Assine no balcão da loja.' } }, 503);
		const signedIn = await signedInSubscriber(await sessaoDaRequisicao(cookies));
		if (signedIn) await fillSignedInContact(body, signedIn.email);
		const v = validarAssinatura(body, planos, { formaOpcional: true });
		if (!v.ok) return json({ erro: { codigo: 'DADOS_INVALIDOS', mensagem: v.mensagem, detalhes: { campo: v.campo } } }, 400);
		if (signedIn) {
			v.dados.email = signedIn.email;
			if (!(await cpfMatchesAccount(signedIn.email, v.dados.cpf))) {
				return json({ erro: { codigo: 'DADOS_INVALIDOS', mensagem: 'Este CPF não é o do seu cadastro na loja. Use o CPF da sua conta.', detalhes: { campo: 'cpf' } } }, 400);
			}
		}
		const result = await verificarCadastro(v.dados);
		const code = trimCouponCode((body as { coupon?: unknown } | null)?.coupon);
		if (!code || 'jaMembro' in result) return json(result);
		const { coupon } = await membershipCoupon(signedIn?.email, v.dados.cpf, code);
		const plan = planos.find((item) => item.nivel === v.dados.nivel)!;
		return json({ ...result, firstMonthCents: couponTotal(plan.precoCentavos, coupon.discountBp), discountBp: coupon.discountBp });
	} catch (error) {
		if (error instanceof PdvError) return json({ erro: { codigo: error.code, mensagem: error.message, detalhes: error.details } }, error.status);
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível continuar agora. Tente novamente.' } }, 503);
	}
};
