/**
 * Assinatura de membro feita no site: cadastro, link "minha assinatura", Pix mensal, cancelamento e lembretes.
 * O PDV é o dono dos planos e do uso (inscrições, consumação e desconto); o pagamento passa por src/lib/pagamentos.ts.
 */
import { randomUUID } from 'node:crypto';
import { sql } from './db';
import { enviarEmail } from './email';
import { novoSegredo, podePagarPix, precisaLembrete, segredoConfere, type DadosAssinatura } from './membros';
import { buscarAssinatura, cancelarAssinaturaMp, criarAssinaturaCartao, mercadoPagoConfigurado } from './mp/cliente';
import { cancelarPixAntigos, novoPix, registrarCancelamento, type PixPublico } from './pagamentos';
import type { PlanoFoto } from './pdv/sync';
import { PdvError } from './pdv/types';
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
};
type LinhaMembro = {
	id: string; nivel: number; forma: Membro['forma']; status: Membro['status']; nome: string; cpf: string; email: string; telefone: string;
	token_hash: string; mp_assinatura: string | null; mp_link: string | null; pago_ate: Date | null; lembrete_em: Date | null;
};
const paraMembro = (m: LinhaMembro): Membro => ({
	id: m.id, nivel: m.nivel, forma: m.forma, status: m.status, nome: m.nome, email: m.email,
	pagoAte: m.pago_ate?.toISOString() ?? null, mpLink: m.status === 'PENDENTE' ? m.mp_link : null,
});

export const linkDaConta = (id: string, segredo: string) => `${SITE_URL}/membros/conta?id=${id}&t=${segredo}`;

const brl = (c: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(c / 100);
const data = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' });
const primeiroNome = (nome: string) => nome.split(' ')[0];

/**
 * Cadastro pelo site. Cartão: devolve a página do Mercado Pago para cadastrar o cartão. Pix: devolve a página da
 * assinatura, onde o Pix do primeiro mês é gerado. Nos dois casos o link da assinatura vai por e-mail.
 * CPF with an active subscription: the link is resent only if the email matches the registered one (otherwise anyone
 * with someone else's CPF could rotate their link and flood their inbox).
 */
export async function assinar(d: DadosAssinatura): Promise<{ redirecionar: string } | { jaMembro: true }> {
	const { planos, assinaturaOnline } = await planosDoSite();
	const plano = planos.find((p) => p.nivel === d.nivel);
	if (!assinaturaOnline || !plano) throw new PdvError('STATUS_INVALIDO', 'A assinatura pelo site está pausada. Assine no balcão da loja.', 503);
	const db = sql();
	const [ativa] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE cpf = ${d.cpf} AND status = 'ATIVA' LIMIT 1`;
	if (ativa) {
		if (ativa.email !== d.email) return { jaMembro: true };
		// novo segredo, só para o e-mail cadastrado; o link antigo só é trocado depois que o e-mail saiu
		// (e-mail fora do ar não deixa o membro sem nenhum link que funcione)
		const { segredo, hash } = novoSegredo();
		await avisar(ativa.email, 'Seu link de assinatura da Jokenpo', [
			`Olá, ${primeiroNome(ativa.nome)}! Alguém (provavelmente você) tentou assinar novamente usando seu CPF.`,
			'Você já tem uma assinatura ativa ou pendente. Use o link abaixo, que substitui os anteriores:',
			linkDaConta(ativa.id, segredo),
		]);
		await db`UPDATE membro SET token_hash = ${hash}, atualizado_em = now() WHERE id = ${ativa.id}`;
		return { jaMembro: true };
	}
	// Cadastro anterior que não chegou a pagar (desistiu no meio): sai, para não ficarem dois pagáveis
	const pendentes = await db<LinhaMembro[]>`SELECT * FROM membro WHERE cpf = ${d.cpf} AND status = 'PENDENTE'`;
	for (const p of pendentes) {
		if (p.mp_assinatura) await cancelarAssinaturaMp(p.mp_assinatura).catch(() => {}); // pendente no Mercado Pago: nada foi cobrado
		await cancelarPixAntigos({ membroId: p.id });
		await registrarCancelamento(p.id, 'Substituída por um cadastro novo');
	}
	const id = randomUUID();
	const { segredo, hash } = novoSegredo();
	await db`
		INSERT INTO membro (id, nivel, forma, nome, cpf, email, telefone, token_hash)
		VALUES (${id}, ${d.nivel}, ${d.forma}, ${d.nome}, ${d.cpf}, ${d.email}, ${d.telefone}, ${hash})`;
	const conta = linkDaConta(id, segredo);
	let destino = conta;
	if (d.forma === 'CARTAO') {
		const a = await criarAssinaturaCartao({
			ref: { tipo: 'ASSINATURA', id },
			valorCentavos: plano.precoCentavos,
			email: d.email,
			motivo: `Jokenpo · ${plano.nome}`,
			voltarPara: `${SITE_URL}/membros/conta?id=${id}&t=${segredo}`,
		});
		if (!a.link) throw new PdvError('STATUS_INVALIDO', 'Não foi possível abrir o Mercado Pago. Tente novamente.', 502);
		await db`UPDATE membro SET mp_assinatura = ${a.id}, mp_link = ${a.link} WHERE id = ${id}`;
		destino = a.link;
	}
	await avisar(d.email, `Sua assinatura ${plano.nome} na Jokenpo`, [
		`Olá, ${primeiroNome(d.nome)}! Sua assinatura do plano ${plano.nome} (${brl(plano.precoCentavos)}/mês) foi registrada.`,
		d.forma === 'CARTAO'
			? 'Assim que o Mercado Pago aprovar o cartão, seu mês começa a valer. No balcão, basta informar seu nome ou CPF.'
			: 'Falta pagar o Pix do primeiro mês para ativar. Nos próximos meses, enviaremos o Pix por e-mail antes do vencimento.',
		'Guarde este link pessoal para pagar, acompanhar ou cancelar sua assinatura:',
		conta,
	]).catch((error) => console.error('[assinaturas] e-mail de cadastro não saiu', error instanceof Error ? error.message : error));
	return { redirecionar: destino };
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

/** Membro pelo link "minha assinatura" (id + segredo). null = link inválido. */
export async function membroPeloLink(id: string | null | undefined, segredo: string | null | undefined): Promise<Membro | null> {
	if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
	const [m] = await sql()<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	return m && segredoConfere(segredo, m.token_hash) ? paraMembro(m) : null;
}

/** Pix da mensalidade (primeiro mês ou renovação a partir de 5 dias antes de vencer). */
export async function pixDaMensalidade(id: string, segredo: string): Promise<PixPublico> {
	const m = await membroPeloLink(id, segredo);
	if (!m) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Link inválido.', 404);
	const { planos, assinaturaOnline } = await planosDoSite();
	const plano = planos.find((p) => p.nivel === m.nivel);
	if (!assinaturaOnline || !plano) throw new PdvError('STATUS_INVALIDO', 'O pagamento pelo site está pausado. Pague no balcão da loja.', 503);
	if (m.forma !== 'PIX') throw new PdvError('STATUS_INVALIDO', 'Esta assinatura é paga no cartão, com cobrança automática todo mês.', 409);
	// Check before (fast message) and again with the member row locked, once the Pix exists (it may have been cancelled
	// or paid in another tab meanwhile)
	const conferir = (linha: { status: string; pago_ate: Date | null }) => {
		if (linha.status === 'CANCELADA') throw new PdvError('STATUS_INVALIDO', 'Esta assinatura foi cancelada. Para voltar, escolha um plano novamente.', 409);
		if (!podePagarPix(linha.pago_ate)) {
			throw new PdvError('STATUS_INVALIDO', `Seu mês está pago até ${data(linha.pago_ate!)}. O Pix do mês seguinte libera 5 dias antes.`, 409);
		}
	};
	const [linha] = await sql()<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	conferir(linha);
	return novoPix(
		{ membroId: id },
		{
			valorCentavos: plano.precoCentavos,
			email: linha.email,
			descricao: `Jokenpo · ${plano.nome} (mensalidade)`,
			conferir: async (tx) => conferir((await tx<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`)[0]),
		},
	);
}

/** Cancelamento pelo próprio membro (tão fácil quanto assinar). Cartão: cancela no Mercado Pago primeiro. */
export async function cancelarPeloLink(id: string, segredo: string) {
	const db = sql();
	const m = await membroPeloLink(id, segredo);
	if (!m) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Link inválido.', 404);
	if (m.status === 'CANCELADA') return paraMembro((await db<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`)[0]);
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
		UPDATE membro SET nome = 'Ex-membro', cpf = '', email = '', telefone = '', token_hash = '', atualizado_em = now()
		WHERE status = 'CANCELADA' AND cpf <> '' AND coalesce(pago_ate, criado_em) < now() - interval '90 days'`;
	// Cadastro que nunca pagou: sai junto com os Pix vencidos dele (a chave estrangeira é conferida no fim do comando)
	const apagados = await db`
		WITH alvo AS (
			SELECT id FROM membro m WHERE status IN ('PENDENTE', 'CANCELADA') AND pago_ate IS NULL AND criado_em < now() - interval '30 days'
				AND NOT EXISTS (SELECT 1 FROM mp_pagamento p WHERE p.membro_id = m.id AND p.status <> 'EXPIRADO')
				AND NOT EXISTS (SELECT 1 FROM pdv_evento e WHERE e.membro_id = m.id)
		), pix AS (DELETE FROM mp_pagamento WHERE membro_id IN (SELECT id FROM alvo))
		DELETE FROM membro WHERE id IN (SELECT id FROM alvo)`;
	const candidatos = await db<LinhaMembro[]>`
		SELECT * FROM membro WHERE forma = 'PIX' AND status = 'ATIVA' AND pago_ate IS NOT NULL
			AND pago_ate < now() + interval '6 days' AND pago_ate > now() - interval '11 days'`;
	let lembretes = 0;
	const { planos } = await planosDoSite();
	for (const m of candidatos) {
		if (!precisaLembrete({ pagoAte: m.pago_ate, lembreteEm: m.lembrete_em }, agora)) continue;
		const plano = planos.find((p) => p.nivel === m.nivel);
		const { segredo, hash } = novoSegredo();
		const venceu = m.pago_ate! < agora;
		try {
			await avisar(m.email, venceu ? 'Sua assinatura venceu | Jokenpo' : 'Seu Pix de renovação | Jokenpo', [
				venceu
					? `Olá, ${primeiroNome(m.nome)}. Seu mês na Jokenpo venceu em ${data(m.pago_ate!)}.`
					: `Olá, ${primeiroNome(m.nome)}. Seu mês na Jokenpo termina em ${data(m.pago_ate!)}.`,
				plano ? `Para continuar no plano ${plano.nome} (${brl(plano.precoCentavos)}/mês), gere o Pix pelo link abaixo:` : 'Para continuar, gere o Pix pelo link abaixo:',
				linkDaConta(m.id, segredo),
				'Este link substitui os anteriores. Se você já pagou na loja, desconsidere esta mensagem. Para parar de renovar, cancele pelo mesmo link.',
			]);
			await db`UPDATE membro SET token_hash = ${hash}, lembrete_em = now() WHERE id = ${m.id}`;
			lembretes++;
		} catch (error) {
			console.error('[assinaturas] lembrete não saiu', m.id, error instanceof Error ? error.message : error);
		}
	}
	return { lembretes, cadastrosApagados: apagados.count };
}
