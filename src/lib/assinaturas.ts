import { reserveCoupon } from './coupons';
import { couponTotal, type SiteCouponConfig } from './pdv/sync';
/**
 * Assinatura de membro feita no site: cadastro, link "minha assinatura", Pix mensal, cancelamento e lembretes.
 * O PDV é o dono dos planos e do uso (inscrições, consumação e desconto); o pagamento passa por src/lib/pagamentos.ts.
 */
import { randomUUID } from 'node:crypto';
import { sql } from './db';
import { enviarEmail } from './email';
import { membroPrincipal, podePagarPix, precisaLembrete, type DadosAssinatura } from './membros';
import { alterarValorAssinaturaMp, buscarAssinatura, cancelarAssinaturaMp, criarAssinaturaCartao, ErroMercadoPago, mercadoPagoConfigurado } from './mp/cliente';
import { cancelarPixAntigos, chargeFirstMembershipCard, novoPix, registrarCancelamento, type DadosPagamento, type PixPublico } from './pagamentos';
import type { PlanoFoto } from './pdv/sync';
import { PdvError } from './pdv/types';
import { abrirSessao, criarLinkDeLogin, DIAS_DO_LINK_LONGO, faxinaDeAcesso, pedirLinkDeLogin, type CookieSessao, type Sessao } from './sessao-membro';
import { SITE_URL } from './site-url';

/** Planos à venda (vêm do PDV) e se dá para assinar pelo site agora. */
export async function planosDoSite(): Promise<{ planos: PlanoFoto[]; assinaturaOnline: boolean }> {
	const [s] = await sql()<{ planos: PlanoFoto[] | null; versao_pdv: number | null }[]>`SELECT planos, versao_pdv FROM pdv_sync WHERE id = 1`;
	const planos = s?.planos ?? [];
	// O PC da loja precisa entender ASSINATURA_PAGA (contrato 3) para abrir o ciclo do membro
	return { planos, assinaturaOnline: planos.length > 0 && (s?.versao_pdv ?? 0) >= 3 && mercadoPagoConfigurado() };
}

export type Membro = {
	id: string;
	nivel: number;
	forma: 'CARTAO' | 'PIX';
	status: 'PENDENTE' | 'ATIVA' | 'CANCELADA';
	nome: string;
	email: string;
	pagoAte: string | null;
	mpLink: string | null;
	/** True when a discounted first-month card signup is active and needs recurring card authorization. */
	renewalPending: boolean;
	/** True when a discounted first-month card charge is currently in review at Mercado Pago. */
	initialCardPending: boolean;
	/** Coupon discount in basis points applied to the unpaid first month, if any. */
	initialCouponBp: number | null;
	/** What the store PC last reported as left this cycle; null = not reported (or no running cycle). */
	saldo: SaldoMembro | null;
	/** Plan change in progress: upgrade waiting for its payment (`imediata`) or downgrade at the next renewal. */
	troca: { nivel: number; imediata: boolean } | null;
};
export type SaldoMembro = {
	cicloInicio: string; cicloFim: string; inscricoesTotal: number; inscricoesRestantes: number;
	consumacaoTotalCentavos: number; consumacaoRestanteCentavos: number; atualizadoEm: string;
};
type LinhaMembro = {
	id: string; nivel: number; forma: Membro['forma']; status: Membro['status']; nome: string; cpf: string; email: string; telefone: string;
	initial_coupon_bp: number | null; initial_card_pending: boolean; renewable_from: Date | null; mp_assinatura: string | null; mp_link: string | null; pago_ate: Date | null; lembrete_em: Date | null; criado_em: Date;
	saldo: Omit<SaldoMembro, 'atualizadoEm'> | null; saldo_em: Date | null; nivel_pendente: number | null; troca_imediata: boolean;
};
const paraMembro = (m: LinhaMembro): Membro => ({
	id: m.id, nivel: m.nivel, forma: m.forma, status: m.status, nome: m.nome, email: m.email,
	pagoAte: m.pago_ate?.toISOString() ?? null, mpLink: m.status === 'PENDENTE' ? m.mp_link : null,
	renewalPending: m.forma === 'CARTAO' && m.status === 'ATIVA' && !m.mp_assinatura,
	initialCardPending: m.forma === 'CARTAO' && m.status === 'PENDENTE' && m.initial_card_pending,
	initialCouponBp: !m.pago_ate ? m.initial_coupon_bp : null,
	// a balance of a cycle that has already ended is not shown
	saldo: m.saldo && m.saldo_em && new Date(m.saldo.cicloFim) > new Date() ? { ...m.saldo, atualizadoEm: m.saldo_em.toISOString() } : null,
	troca: m.nivel_pendente ? { nivel: m.nivel_pendente, imediata: m.troca_imediata } : null,
});

/** Plan the next monthly charge is for: a scheduled downgrade, otherwise the current plan. */
const nivelDaRenovacao = (m: { nivel: number; nivel_pendente: number | null; troca_imediata: boolean }) =>
	m.nivel_pendente && !m.troca_imediata ? m.nivel_pendente : m.nivel;

const brl = (c: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(c / 100);
const data = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' });
const primeiroNome = (nome: string) => nome.split(' ')[0];

/**
 * The checkout's first step for a plan: an active subscription on that CPF stops here (an access link goes out when the
 * e-mail is the registered one, as in `assinar`). Saves nothing.
 */
export async function verificarCadastro(d: DadosAssinatura): Promise<{ ok: true } | { jaMembro: true }> {
	const [ativa] = await sql()<{ email: string }[]>`SELECT email FROM membro WHERE cpf = ${d.cpf} AND status = 'ATIVA' LIMIT 1`;
	if (!ativa) return { ok: true };
	if (ativa.email.toLowerCase() === d.email) await pedirLinkDeLogin(d.email);
	return { jaMembro: true };
}

/**
 * Sign-up on the site. With `pagamento` (the checkout page): card = the subscription is authorized with the Payment
 * Brick's card token (a refused card throws PAGAMENTO_RECUSADO and nothing is saved); Pix = the answer carries the first
 * month's Pix to show on the page. Without it (legacy): card returns Mercado Pago's page to register the card, Pix the
 * account page. Either way the visitor gets a session limited to the new subscription, and the e-mail carries an access
 * link.
 * CPF with an active subscription: an access link is sent only if the e-mail matches the registered one (otherwise anyone
 * with someone else's CPF could flood their inbox).
 */
export async function assinar(
	d: DadosAssinatura,
	pagamento?: { cardToken?: string },
	discount?: { coupon: SiteCouponConfig; customer: string; firstPayment?: Exclude<DadosPagamento, { meio: 'pix' }> },
): Promise<{ redirecionar: string; sessao: CookieSessao; pix?: PixPublico } | { jaMembro: true }> {
	const { planos, assinaturaOnline } = await planosDoSite();
	const plano = planos.find((p) => p.nivel === d.nivel);
	if (!assinaturaOnline || !plano) throw new PdvError('STATUS_INVALIDO', 'A assinatura pelo site está pausada. Assine no balcão da loja.', 503);
	const db = sql();
	const [ativa] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE cpf = ${d.cpf} AND status = 'ATIVA' LIMIT 1`;
	if (ativa) {
		if (ativa.email.toLowerCase() === d.email) await pedirLinkDeLogin(d.email);
		return { jaMembro: true };
	}
	// Cadastro anterior que não chegou a pagar (desistiu no meio): sai, para não ficarem dois pagáveis
	const pendentes = await db<LinhaMembro[]>`SELECT * FROM membro WHERE cpf = ${d.cpf} AND status = 'PENDENTE'`;
	for (const p of pendentes) {
		if (p.initial_card_pending) throw new PdvError('STATUS_INVALIDO', 'Seu primeiro pagamento ainda está em análise. Acompanhe em Minha conta.', 409);
		if (p.mp_assinatura) await cancelarAssinaturaMp(p.mp_assinatura).catch(() => {}); // pendente no Mercado Pago: nada foi cobrado
		await cancelarPixAntigos({ membroId: p.id });
		await registrarCancelamento(p.id, 'Substituída por um cadastro novo');
	}
	const id = randomUUID();
	const conta = `${SITE_URL}/conta`;
	// Card on the checkout page: authorize first, so a refused card leaves no half-made subscription behind
	let authorizedId: string | null = null;
	if (d.forma === 'CARTAO' && pagamento && !discount) {
		if (!pagamento.cardToken) throw new PdvError('DADOS_INVALIDOS', 'Dados do cartão incompletos. Tente novamente.', 400);
		try {
			const a = await criarAssinaturaCartao({
				ref: { tipo: 'ASSINATURA', id },
				valorCentavos: plano.precoCentavos,
				email: d.email,
				motivo: `Jokenpo · ${plano.nome}`,
				voltarPara: conta,
				cardToken: pagamento.cardToken,
			});
			if (a.status !== 'authorized') {
				await cancelarAssinaturaMp(a.id).catch(() => {});
				throw new PdvError('PAGAMENTO_RECUSADO', 'Cartão recusado. Confira os dados ou use outro cartão.', 402);
			}
			authorizedId = a.id;
		} catch (error) {
			if (error instanceof ErroMercadoPago && error.status >= 400 && error.status < 500) {
				throw new PdvError('PAGAMENTO_RECUSADO', 'Cartão recusado. Confira os dados ou use outro cartão.', 402);
			}
			throw error;
		}
	}
	if (discount && (!pagamento || (d.forma === 'CARTAO' && !discount.firstPayment))) {
		throw new PdvError('DADOS_INVALIDOS', 'Escolha uma forma de pagamento válida para usar o cupom.', 400);
	}
	await db.begin(async (tx) => {
		if (discount) await reserveCoupon(tx, discount.coupon, discount.customer, { memberId: id });
		await tx`
			INSERT INTO membro (id, nivel, forma, nome, cpf, email, telefone, mp_assinatura, initial_coupon_bp, initial_card_pending)
			VALUES (${id}, ${d.nivel}, ${d.forma}, ${d.nome}, ${d.cpf}, ${d.email}, ${d.telefone}, ${authorizedId},
				${discount?.coupon.discountBp ?? null}, ${!!discount?.firstPayment})`;
	});
	let destino = conta;
	const firstMonthCents = discount ? couponTotal(plano.precoCentavos, discount.coupon.discountBp) : plano.precoCentavos;
	if (discount?.firstPayment) {
		try {
			const firstChargeStatus = await chargeFirstMembershipCard(id, d.email, firstMonthCents, plano.nome, discount.firstPayment);
			destino = firstChargeStatus === 'APROVADO' ? `${conta}?pago=cartao-cupom` : `${conta}?pago=cartao-analise`;
		} catch (error) {
			const [savedPayment] = await db<{ id: string }[]>`SELECT id FROM mp_pagamento WHERE membro_id = ${id} LIMIT 1`;
			if (!savedPayment || (error instanceof PdvError && error.status === 402)) {
				await registrarCancelamento(id, error instanceof PdvError && error.status === 402 ? 'Cartão recusado' : 'Falha na cobrança inicial');
			}
			throw error;
		}
	}
	if (d.forma === 'CARTAO' && !pagamento && !discount) {
		const a = await criarAssinaturaCartao({
			ref: { tipo: 'ASSINATURA', id },
			valorCentavos: plano.precoCentavos,
			email: d.email,
			motivo: `Jokenpo · ${plano.nome}`,
			voltarPara: conta,
		});
		if (!a.link) throw new PdvError('STATUS_INVALIDO', 'Não foi possível abrir o Mercado Pago. Tente novamente.', 502);
		await db`UPDATE membro SET mp_assinatura = ${a.id}, mp_link = ${a.link} WHERE id = ${id}`;
		destino = a.link;
	}
	const sessao = await abrirSessao(d.email, id);
	// Pix on the checkout page: the first month's code goes back with the answer
	let pix: PixPublico | undefined;
	if (d.forma === 'PIX' && pagamento) {
		const [linha] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
		pix = await pixDaMensalidade(paraMembro(linha));
	}
	const priceSummary = discount
		? `Olá, ${primeiroNome(d.nome)}! Sua assinatura do plano ${plano.nome} (1º mês por ${brl(firstMonthCents)} com cupom; depois ${brl(plano.precoCentavos)}/mês) foi registrada.`
		: `Olá, ${primeiroNome(d.nome)}! Sua assinatura do plano ${plano.nome} (${brl(plano.precoCentavos)}/mês) foi registrada.`;
	const methodSummary = d.forma === 'CARTAO'
		? discount
			? 'Assim que o pagamento do 1º mês for aprovado, seu plano começa a valer e você poderá ativar a renovação automática no cartão em Minha conta.'
			: 'Assim que o Mercado Pago aprovar o cartão, seu mês começa a valer. No balcão, basta informar seu nome ou CPF.'
		: 'Falta pagar o Pix do primeiro mês para ativar. Nos próximos meses, enviaremos o Pix por e-mail antes do vencimento.';
	await avisar(d.email, `Sua assinatura ${plano.nome} na Jokenpo`, [
		priceSummary,
		methodSummary,
		'Para acompanhar, pagar ou cancelar sua assinatura, entre pelo link abaixo:',
		await criarLinkDeLogin(d.email, DIAS_DO_LINK_LONGO * 86_400_000),
		`O link funciona uma única vez e expira em ${DIAS_DO_LINK_LONGO} dias. Depois, é só pedir um novo em ${SITE_URL}/membros/entrar.`,
	]).catch((error) => console.error('[assinaturas] e-mail de cadastro não saiu', error instanceof Error ? error.message : error));
	return { redirecionar: destino, sessao, ...(pix ? { pix } : {}) };
}

async function avisar(para: string, assunto: string, linhas: string[]) {
	await enviarEmail({
		para,
		assunto,
		texto: [...linhas, '', 'Jokenpo · Shopping New Way Center, loja 24 · Natal/RN · Seg a Sáb, 14h às 22h', 'Dúvidas? Responda a este e-mail ou fale conosco no WhatsApp.'].join('\n\n'),
		de: 'Jokenpo',
		responderPara: 'contato@jokenpo.cards',
	});
}

/** Subscriptions the session can see: all of the e-mail's, or only the one a sign-up session is limited to. */
export async function membrosDaSessao(sessao: Sessao): Promise<Membro[]> {
	const linhas = sessao.membroId
		? await sql()<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${sessao.membroId}`
		: await sql()<LinhaMembro[]>`SELECT * FROM membro WHERE email <> '' AND lower(email) = ${sessao.email}`;
	return linhas.map(paraMembro);
}

/** The subscription shown on the account page (and acted on by the pay/cancel buttons). */
export async function membroDaSessao(sessao: Sessao): Promise<Membro | null> {
	return membroPrincipal((await membrosDaSessao(sessao)).map((m) => ({ ...m, criadoEm: m.pagoAte ?? '' }))) ?? null;
}

export type PedidoDoMembro = { id: string; numero: number; status: string; totalCentavos: number; criadoEm: string };

/** Orders of the session's account (store account or subscriptions), newest first. Only for sessions proven by e-mail. */
export async function pedidosDaSessao(sessao: Sessao, limite = 20): Promise<PedidoDoMembro[]> {
	if (sessao.membroId) return [];
	const linhas = await sql()<{ id: string; numero: number; status: string; total_centavos: number; criado_em: Date }[]>`
		SELECT p.id, p.numero, p.status, p.total_centavos, p.criado_em FROM pdv_pedido p
		WHERE p.conta_email = ${sessao.email}
			OR p.membro_id IN (SELECT id FROM membro WHERE email <> '' AND lower(email) = ${sessao.email})
		ORDER BY p.criado_em DESC LIMIT ${limite}`;
	return linhas.map((l) => ({ id: l.id, numero: l.numero, status: l.status, totalCentavos: l.total_centavos, criadoEm: l.criado_em.toISOString() }));
}

/** Pix da mensalidade (primeiro mês ou renovação a partir de 5 dias antes de vencer). */
export async function pixDaMensalidade(m: Membro): Promise<PixPublico> {
	const id = m.id;
	const { planos, assinaturaOnline } = await planosDoSite();
	const [atual] = await sql()<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	const plano = planos.find((p) => p.nivel === nivelDaRenovacao(atual));
	if (!assinaturaOnline || !plano) throw new PdvError('STATUS_INVALIDO', 'O pagamento pelo site está pausado. Pague no balcão da loja.', 503);
	if (m.forma !== 'PIX') throw new PdvError('STATUS_INVALIDO', 'Esta assinatura é paga no cartão, com cobrança automática todo mês.', 409);
	// Check before (fast message) and again with the member row locked, once the Pix exists (it may have been cancelled
	// or paid in another tab meanwhile)
	const conferir = (linha: { status: string; pago_ate: Date | null }) => {
		if (linha.status === 'CANCELADA') throw new PdvError('STATUS_INVALIDO', 'Esta assinatura foi cancelada. Para voltar, escolha um plano novamente.', 409);
		if (!podePagarPix(linha.pago_ate)) {
			throw new PdvError('STATUS_INVALIDO', `Seu próximo mês já está pago, até ${data(linha.pago_ate!)}.`, 409);
		}
	};
	const [linha] = await sql()<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	conferir(linha);
	return novoPix(
		{ membroId: id },
		{
			valorCentavos: !linha.pago_ate && linha.initial_coupon_bp ? couponTotal(plano.precoCentavos, linha.initial_coupon_bp) : plano.precoCentavos,
			email: linha.email,
			descricao: `Jokenpo · ${plano.nome} (mensalidade)`,
			conferir: async (tx) => {
				const [current] = await tx<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
				conferir(current);
				if (linha.initial_coupon_bp && !linha.pago_ate && current.pago_ate) {
					throw new PdvError('STATUS_INVALIDO', 'O primeiro mês já foi pago. Atualize a página.', 409);
				}
			},
		},
	);
}

/** The store PC starts an upgrade's cycle at the payment from contract 5 on (`imediato` in ASSINATURA_PAGA). */
export const CONTRATO_TROCA_IMEDIATA = 5;

export type ResultadoTroca = { ok: true } | { redirecionar: string } | { pix: PixPublico };

/**
 * Plan change from the account page. Same plan as now = undo a pending change. Smaller plan = from the next renewal
 * (the card's monthly amount changes in Mercado Pago now; the next Pix uses the new price). Bigger plan = paid now with
 * the member's own method and starting now: card = a new card subscription authorized with the Payment Brick's token
 * (the old one is cancelled); Pix = the new plan's Pix. The change applies when that payment is approved (see
 * `registrarMensalidade` in pagamentos.ts).
 */
export async function trocarPlano(m: Membro, nivel: number, pagamento?: { forma: 'CARTAO' | 'PIX'; cardToken?: string }): Promise<ResultadoTroca> {
	const db = sql();
	const [linha] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${m.id}`;
	if (!linha || linha.status !== 'ATIVA') throw new PdvError('STATUS_INVALIDO', 'Sua assinatura não está ativa. Para voltar, assine de novo.', 409);
	const { planos, assinaturaOnline } = await planosDoSite();
	const alvo = planos.find((p) => p.nivel === nivel);
	const atual = planos.find((p) => p.nivel === linha.nivel);
	if (!assinaturaOnline || !atual) throw new PdvError('STATUS_INVALIDO', 'A troca pelo site está pausada. Troque no balcão da loja.', 503);
	if (!alvo) throw new PdvError('DADOS_INVALIDOS', 'Escolha um plano para continuar.', 400);

	if (alvo.nivel === linha.nivel) {
		if (!linha.nivel_pendente) return { ok: true };
		if (linha.troca_imediata && linha.forma === 'CARTAO') {
			throw new PdvError('STATUS_INVALIDO', 'A troca já está sendo cobrada no cartão.', 409);
		}
		if (linha.troca_imediata) await cancelarPixAntigos({ membroId: linha.id });
		else if (linha.forma === 'CARTAO' && linha.mp_assinatura) await alterarValorAssinaturaMp(linha.mp_assinatura, atual.precoCentavos);
		await db`UPDATE membro SET nivel_pendente = NULL, troca_imediata = false, atualizado_em = now() WHERE id = ${linha.id}`;
		return { ok: true };
	}

	if (alvo.precoCentavos < atual.precoCentavos) {
		if (linha.forma === 'CARTAO' && linha.mp_assinatura) await alterarValorAssinaturaMp(linha.mp_assinatura, alvo.precoCentavos);
		await db`UPDATE membro SET nivel_pendente = ${alvo.nivel}, troca_imediata = false, atualizado_em = now() WHERE id = ${linha.id}`;
		return { ok: true };
	}

	const [sync] = await db<{ versao_pdv: number | null }[]>`SELECT versao_pdv FROM pdv_sync WHERE id = 1`;
	if ((sync?.versao_pdv ?? 0) < CONTRATO_TROCA_IMEDIATA) {
		throw new PdvError('STATUS_INVALIDO', 'Não dá para mudar online agora. Faça a troca no balcão da loja.', 409);
	}
	if (!pagamento || pagamento.forma !== linha.forma) throw new PdvError('DADOS_INVALIDOS', 'Escolha a forma de pagamento da sua assinatura.', 400);
	if (linha.forma === 'CARTAO') {
		if (!pagamento.cardToken) throw new PdvError('DADOS_INVALIDOS', 'Dados do cartão incompletos. Tente novamente.', 400);
		let novo: string;
		try {
			const a = await criarAssinaturaCartao({
				ref: { tipo: 'ASSINATURA', id: linha.id },
				valorCentavos: alvo.precoCentavos,
				email: linha.email,
				motivo: `Jokenpo · ${alvo.nome}`,
				voltarPara: `${SITE_URL}/conta`,
				cardToken: pagamento.cardToken,
			});
			if (a.status !== 'authorized') {
				await cancelarAssinaturaMp(a.id).catch(() => {});
				throw new PdvError('PAGAMENTO_RECUSADO', 'Cartão recusado. Confira os dados ou use outro cartão.', 402);
			}
			novo = a.id;
		} catch (error) {
			if (error instanceof ErroMercadoPago && error.status >= 400 && error.status < 500) {
				throw new PdvError('PAGAMENTO_RECUSADO', 'Cartão recusado. Confira os dados ou use outro cartão.', 402);
			}
			throw error;
		}
		const antigo = linha.mp_assinatura;
		await db`
			UPDATE membro SET nivel_pendente = ${alvo.nivel}, troca_imediata = true, mp_assinatura = ${novo}, atualizado_em = now()
			WHERE id = ${linha.id}`;
		// the old card subscription stops; its "cancelled" notice is ignored (no longer the member's, see pagamentos.ts)
		if (antigo) await cancelarAssinaturaMp(antigo).catch((error) => console.error('[assinaturas] assinatura antiga não cancelou', antigo, error instanceof Error ? error.message : error));
		return { redirecionar: `${SITE_URL}/conta` };
	}
	// Pix: an open renewal Pix (old price) gives way to the new plan's
	if (await cancelarPixAntigos({ membroId: linha.id })) {
		throw new PdvError('STATUS_INVALIDO', 'Um Pix seu acabou de ser pago. Recarregue a página.', 409);
	}
	await db`UPDATE membro SET nivel_pendente = ${alvo.nivel}, troca_imediata = true, atualizado_em = now() WHERE id = ${linha.id}`;
	const pix = await novoPix(
		{ membroId: linha.id },
		{ valorCentavos: alvo.precoCentavos, email: linha.email, descricao: `Jokenpo · ${alvo.nome} (troca de plano)`, conferir: async () => {} },
	);
	return { pix };
}

/**
 * Authorizes recurring monthly card charges at Mercado Pago for an active card member whose discounted first month
 * was paid separately. Schedules the first recurring charge for `pago_ate` if still in the future.
 */
export async function activateCardRenewal(m: Membro, cardToken: string | undefined): Promise<{ redirecionar: string }> {
	const db = sql();
	const [linha] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${m.id}`;
	if (!linha || linha.status !== 'ATIVA') {
		throw new PdvError('STATUS_INVALIDO', 'Sua assinatura ainda não está ativa.', 409);
	}
	if (linha.forma !== 'CARTAO') {
		throw new PdvError('STATUS_INVALIDO', 'Esta assinatura é paga via Pix.', 409);
	}
	if (linha.mp_assinatura) {
		return { redirecionar: '/conta?pago=renovacao' };
	}
	if (!cardToken) {
		throw new PdvError('DADOS_INVALIDOS', 'Dados do cartão incompletos. Tente novamente.', 400);
	}
	const { planos, assinaturaOnline } = await planosDoSite();
	const plano = planos.find((p) => p.nivel === nivelDaRenovacao(linha));
	if (!assinaturaOnline || !plano) {
		throw new PdvError('STATUS_INVALIDO', 'A assinatura pelo site está pausada. Fale com a loja.', 503);
	}
	const startDate = linha.pago_ate && linha.pago_ate.getTime() > Date.now() + 5 * 60_000 ? linha.pago_ate : undefined;
	let authorizedId: string;
	try {
		const subscription = await criarAssinaturaCartao({
			ref: { tipo: 'ASSINATURA', id: linha.id },
			valorCentavos: plano.precoCentavos,
			email: linha.email,
			motivo: `Jokenpo · ${plano.nome}`,
			voltarPara: `${SITE_URL}/conta`,
			cardToken,
			startDate,
		});
		if (subscription.status !== 'authorized') {
			await cancelarAssinaturaMp(subscription.id).catch(() => {});
			throw new PdvError('PAGAMENTO_RECUSADO', 'Cartão recusado. Confira os dados ou use outro cartão.', 402);
		}
		authorizedId = subscription.id;
	} catch (error) {
		if (error instanceof ErroMercadoPago && error.status >= 400 && error.status < 500) {
			throw new PdvError('PAGAMENTO_RECUSADO', 'Cartão recusado. Confira os dados ou use outro cartão.', 402);
		}
		throw error;
	}
	const updated = await db<{ id: string }[]>`
		UPDATE membro SET mp_assinatura = ${authorizedId}, mp_link = NULL, atualizado_em = now()
		WHERE id = ${linha.id} AND status = 'ATIVA' AND forma = 'CARTAO' AND mp_assinatura IS NULL
		RETURNING id`;
	if (updated.length === 0) {
		await cancelarAssinaturaMp(authorizedId).catch(() => {});
		throw new PdvError('STATUS_INVALIDO', 'A assinatura mudou de estado. Atualize a página.', 409);
	}
	return { redirecionar: '/conta?pago=renovacao' };
}

/** Cancelamento pelo próprio membro (tão fácil quanto assinar). Cartão: cancela no Mercado Pago primeiro. */
export async function cancelarAssinatura(m: Membro) {
	const db = sql();
	const id = m.id;
	if (m.status === 'CANCELADA') return m;
	const [linha] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	if (linha.forma === 'CARTAO' && linha.mp_assinatura) {
		try {
			await cancelarAssinaturaMp(linha.mp_assinatura);
		} catch (error) {
			console.error('[assinaturas] cancelamento no Mercado Pago falhou', error instanceof Error ? error.message : error);
			// already cancelled there (missed webhook): go on and cancel here too
			const noMp = await buscarAssinatura(linha.mp_assinatura).catch(() => null);
			if (noMp?.status !== 'cancelled') {
				throw new PdvError('STATUS_INVALIDO', 'Não foi possível cancelar agora. Tente novamente.', 502);
			}
		}
	}
	// A generated, unpaid Pix must not stay payable after cancelling
	await cancelarPixAntigos({ membroId: id });
	await registrarCancelamento(id, 'Cancelada pelo membro no site');
	const [depois] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	await avisar(depois.email, 'Assinatura cancelada | Jokenpo', [
		`Olá, ${primeiroNome(depois.nome)}. Confirmamos o cancelamento da sua assinatura na Jokenpo.`,
		depois.pago_ate && depois.pago_ate > new Date()
			? `Seu mês já pago continua válido até ${data(depois.pago_ate)}.`
			: 'Quando quiser voltar, é só escolher um plano novamente em nosso site.',
	]).catch(() => {});
	return paraMembro(depois);
}

// ─── Faxina diária ──────────────────────────────────────

/**
 * Lembretes do Pix mensal (5 dias antes de vencer), Pix vencido marcado como expirado e cadastro que nunca pagou
 * apagado depois de 30 dias (LGPD). Roda na faxina diária (`manutencao-pdv`).
 */
export async function faxinaDasAssinaturas(agora = new Date()) {
	const db = sql();
	// An overdue pending Pix is only marked expired after Mercado Pago was checked after it expired (conciliarPixVencidos).
	// Not checked yet (Mercado Pago down): wait; give up after 7 days.
	await db`
		UPDATE mp_pagamento SET status = 'EXPIRADO', atualizado_em = now()
		WHERE status = 'PENDENTE' AND expira_em < now() - interval '1 day' AND (consultado_em > expira_em OR expira_em < now() - interval '7 days')`;
	// LGPD: cancelled members with no paid month for 90 days lose their personal data (payments are kept)
	await db`
		UPDATE membro SET nome = 'Ex-membro', cpf = '', email = '', telefone = '', token_hash = NULL, saldo = NULL, saldo_em = NULL, atualizado_em = now()
		WHERE status = 'CANCELADA' AND cpf <> '' AND coalesce(pago_ate, criado_em) < now() - interval '90 days'`;
	// Cadastro que nunca pagou: sai junto com os Pix vencidos dele (a chave estrangeira é conferida no fim do comando)
	const apagados = await db`
		WITH alvo AS (
			SELECT id FROM membro m WHERE status IN ('PENDENTE', 'CANCELADA') AND pago_ate IS NULL AND criado_em < now() - interval '30 days'
				AND NOT EXISTS (SELECT 1 FROM mp_pagamento p WHERE p.membro_id = m.id AND p.status <> 'EXPIRADO')
				AND NOT EXISTS (SELECT 1 FROM pdv_evento e WHERE e.membro_id = m.id)
		), pix AS (DELETE FROM mp_pagamento WHERE membro_id IN (SELECT id FROM alvo)),
		coupons AS (DELETE FROM site_coupon_redemption WHERE member_id IN (SELECT id FROM alvo) AND redeemed_at IS NULL)
		DELETE FROM membro WHERE id IN (SELECT id FROM alvo)`;
	const candidatos = await db<LinhaMembro[]>`
		SELECT * FROM membro
		WHERE (forma = 'PIX' OR (forma = 'CARTAO' AND mp_assinatura IS NULL))
			AND status = 'ATIVA' AND pago_ate IS NOT NULL
			AND pago_ate < now() + interval '6 days' AND pago_ate > now() - interval '11 days'`;
	let lembretes = 0;
	const { planos } = await planosDoSite();
	for (const m of candidatos) {
		if (!precisaLembrete({ pagoAte: m.pago_ate, lembreteEm: m.lembrete_em }, agora)) continue;
		const plano = planos.find((p) => p.nivel === nivelDaRenovacao(m));
		const venceu = m.pago_ate! < agora;
		const isCardRenewal = m.forma === 'CARTAO';
		const subject = isCardRenewal
			? venceu
				? 'Ative sua renovação no cartão | Jokenpo'
				: 'Ative sua renovação automática | Jokenpo'
			: venceu
				? 'Sua assinatura venceu | Jokenpo'
				: 'Seu Pix de renovação | Jokenpo';
		const intro = isCardRenewal
			? venceu
				? `Olá, ${primeiroNome(m.nome)}. Seu primeiro mês na Jokenpo venceu em ${data(m.pago_ate!)}.`
				: `Olá, ${primeiroNome(m.nome)}. Seu primeiro mês na Jokenpo termina em ${data(m.pago_ate!)}.`
			: venceu
				? `Olá, ${primeiroNome(m.nome)}. Seu mês na Jokenpo venceu em ${data(m.pago_ate!)}.`
				: `Olá, ${primeiroNome(m.nome)}. Seu mês na Jokenpo termina em ${data(m.pago_ate!)}.`;
		const actionLine = isCardRenewal
			? plano
				? `Para continuar no plano ${plano.nome} (${brl(plano.precoCentavos)}/mês), ative a renovação automática no cartão em Minha conta pelo link abaixo:`
				: 'Para continuar, ative a renovação automática no cartão pelo link abaixo:'
			: plano
				? `Para continuar no plano ${plano.nome} (${brl(plano.precoCentavos)}/mês), gere o Pix pelo link abaixo:`
				: 'Para continuar, gere o Pix pelo link abaixo:';
		try {
			await avisar(m.email, subject, [
				intro,
				actionLine,
				await criarLinkDeLogin(m.email, DIAS_DO_LINK_LONGO * 86_400_000),
				`O link funciona uma única vez e expira em ${DIAS_DO_LINK_LONGO} dias. Se você já pagou na loja, desconsidere esta mensagem. Para parar de renovar, cancele na mesma página.`,
			]);
			await db`UPDATE membro SET lembrete_em = now() WHERE id = ${m.id}`;
			lembretes++;
		} catch (error) {
			console.error('[assinaturas] lembrete não saiu', m.id, error instanceof Error ? error.message : error);
		}
	}
	await faxinaDeAcesso();
	return { lembretes, cadastrosApagados: apagados.count };
}
