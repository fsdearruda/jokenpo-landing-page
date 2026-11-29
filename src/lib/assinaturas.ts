/**
 * Assinatura de membro feita no site: cadastro, link "minha assinatura", Pix mensal, cancelamento e lembretes.
 * O PDV é o dono dos planos e do uso (inscrições, consumação e desconto); o pagamento passa por src/lib/pagamentos.ts.
 */
import { randomUUID } from 'node:crypto';
import { sql } from './db';
import { enviarEmail } from './email';
import { novoSegredo, podePagarPix, precisaLembrete, segredoConfere, type DadosAssinatura } from './membros';
import { cancelarAssinaturaMp, criarAssinaturaCartao, criarPix, mercadoPagoConfigurado } from './mp/cliente';
import { MINUTOS_PIX, cancelarPixAntigos, estadoDoPix, registrarCancelamento, type PixPublico } from './pagamentos';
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
 * Quem já tem assinatura ativa com o CPF recebe o link de novo (a resposta não diz de quem é o CPF).
 */
export async function assinar(d: DadosAssinatura): Promise<{ redirecionar: string } | { jaMembro: true }> {
	const { planos, assinaturaOnline } = await planosDoSite();
	const plano = planos.find((p) => p.nivel === d.nivel);
	if (!assinaturaOnline || !plano) throw new PdvError('STATUS_INVALIDO', 'A assinatura pelo site está pausada agora. Assina no balcão da loja.', 503);
	const db = sql();
	const [ativa] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE cpf = ${d.cpf} AND status = 'ATIVA' LIMIT 1`;
	if (ativa) {
		// novo segredo, só para o e-mail cadastrado; o link antigo só é trocado depois que o e-mail saiu
		// (e-mail fora do ar não deixa o membro sem nenhum link que funcione)
		const { segredo, hash } = novoSegredo();
		await avisar(ativa.email, 'Sua assinatura Jokenpo', [
			`Oi, ${primeiroNome(ativa.nome)}! Alguém (provavelmente você) tentou assinar de novo com o seu CPF.`,
			'Você já é membro. Para ver, pagar ou cancelar a sua assinatura, use este link (ele substitui os anteriores):',
			linkDaConta(ativa.id, segredo),
		]);
		await db`UPDATE membro SET token_hash = ${hash}, atualizado_em = now() WHERE id = ${ativa.id}`;
		return { jaMembro: true };
	}
	// Cadastro anterior que não chegou a pagar (desistiu no meio): sai, para não ficarem dois pagáveis
	const pendentes = await db<LinhaMembro[]>`SELECT * FROM membro WHERE cpf = ${d.cpf} AND status = 'PENDENTE'`;
	for (const p of pendentes) {
		if (p.mp_assinatura) await cancelarAssinaturaMp(p.mp_assinatura).catch(() => {}); // pendente no Mercado Pago: nada foi cobrado
		await cancelarPixAntigos(db, { membroId: p.id });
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
		if (!a.link) throw new PdvError('STATUS_INVALIDO', 'O Mercado Pago não abriu o pagamento agora. Tenta de novo em instantes.', 502);
		await db`UPDATE membro SET mp_assinatura = ${a.id}, mp_link = ${a.link} WHERE id = ${id}`;
		destino = a.link;
	}
	await avisar(d.email, `Sua assinatura Jokenpo · ${plano.nome}`, [
		`Oi, ${primeiroNome(d.nome)}! Recebemos o seu pedido de assinatura (${plano.nome}, ${brl(plano.precoCentavos)} por mês).`,
		d.forma === 'CARTAO'
			? 'Assim que o Mercado Pago aprovar o cartão, o seu mês começa e vale na loja: é só dizer seu nome ou CPF no balcão.'
			: 'Falta pagar o Pix do primeiro mês. Depois, todo mês a gente manda um lembrete por e-mail com o Pix do mês seguinte.',
		'Para pagar, ver ou cancelar a sua assinatura, guarde este link (ele é só seu):',
		conta,
	]).catch((error) => console.error('[assinaturas] e-mail de cadastro não saiu', error instanceof Error ? error.message : error));
	return { redirecionar: destino };
}

async function avisar(para: string, assunto: string, linhas: string[]) {
	await enviarEmail({
		para,
		assunto,
		texto: [...linhas, '', 'Jokenpo · Shopping New Way Center, loja 24 · Natal/RN', 'Dúvidas: responda este e-mail ou chame no WhatsApp.'].join('\n\n'),
		de: 'Jokenpo',
		responderPara: 'contato@jokenpo.cards',
	});
}

/** Membro pelo link "minha assinatura" (id + segredo). null = link inválido. */
export async function membroPeloLink(id: string | null | undefined, segredo: string | null | undefined): Promise<Membro | null> {
	if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
	const [m] = await sql()<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	return m && segredoConfere(segredo, m.token_hash) ? paraMembro(m) : null;
}

/** Pix da mensalidade (primeiro mês ou renovação a partir de 5 dias antes de vencer). */
export async function pixDaMensalidade(id: string, segredo: string): Promise<PixPublico> {
	const m = await membroPeloLink(id, segredo);
	if (!m) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Link inválido.', 404);
	const { planos, assinaturaOnline } = await planosDoSite();
	const plano = planos.find((p) => p.nivel === m.nivel);
	if (!assinaturaOnline || !plano) throw new PdvError('STATUS_INVALIDO', 'O pagamento pelo site está pausado agora. Paga no balcão da loja.', 503);
	if (m.forma !== 'PIX') throw new PdvError('STATUS_INVALIDO', 'Esta assinatura é no cartão: o Mercado Pago cobra sozinho todo mês.', 409);
	if (m.status === 'CANCELADA') throw new PdvError('STATUS_INVALIDO', 'Esta assinatura foi cancelada. Para voltar, assine de novo.', 409);
	// Uma conexão só por função (db.ts): nada de consulta fora da transação enquanto ela está aberta
	const novo = await sql().begin(async (tx) => {
		const [linha] = await tx<{ email: string; pago_ate: Date | null }[]>`SELECT email, pago_ate FROM membro WHERE id = ${id} FOR UPDATE`;
		const [aberto] = await tx<{ id: string }[]>`
			SELECT id FROM mp_pagamento WHERE membro_id = ${id} AND status = 'PENDENTE' AND expira_em > now() + interval '2 minutes' LIMIT 1`;
		if (aberto) return null;
		if (!podePagarPix(linha.pago_ate)) {
			throw new PdvError('STATUS_INVALIDO', `Seu mês está pago até ${data(linha.pago_ate!)}. O Pix do mês seguinte libera 5 dias antes.`, 409);
		}
		await cancelarPixAntigos(tx, { membroId: id });
		const order = await criarPix({
			ref: { tipo: 'ASSINATURA', id },
			valorCentavos: plano.precoCentavos,
			email: linha.email,
			descricao: `Jokenpo · ${plano.nome} (mensalidade)`,
			minutos: MINUTOS_PIX,
		});
		const expira = order.pagamento?.expiraEm ? new Date(order.pagamento.expiraEm) : new Date(Date.now() + MINUTOS_PIX * 60_000);
		await tx`
			INSERT INTO mp_pagamento (id, tipo, membro_id, mp_order_id, valor_centavos, metodo, status, qr_code, qr_code_base64, ticket_url, expira_em)
			VALUES (${randomUUID()}, 'ASSINATURA', ${id}, ${order.id}, ${plano.precoCentavos}, 'PIX', 'PENDENTE',
				${order.pagamento?.qrCode ?? null}, ${order.pagamento?.qrCodeBase64 ?? null}, ${order.pagamento?.ticketUrl ?? null}, ${expira})`;
		return {
			status: 'PENDENTE',
			valorCentavos: plano.precoCentavos,
			qrCode: order.pagamento?.qrCode ?? null,
			qrCodeBase64: order.pagamento?.qrCodeBase64 ?? null,
			ticketUrl: order.pagamento?.ticketUrl ?? null,
			expiraEm: expira.toISOString(),
		} satisfies PixPublico;
	});
	return novo ?? (await estadoDoPix({ membroId: id }))!;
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
			throw new PdvError('STATUS_INVALIDO', 'O Mercado Pago não respondeu agora e o cartão continuaria sendo cobrado. Tenta de novo em instantes.', 502);
		}
	}
	await registrarCancelamento(id, 'Cancelada pelo membro no site');
	const [depois] = await db<LinhaMembro[]>`SELECT * FROM membro WHERE id = ${id}`;
	await avisar(depois.email, 'Assinatura Jokenpo cancelada', [
		`Oi, ${primeiroNome(depois.nome)}! Sua assinatura foi cancelada e não renova mais.`,
		depois.pago_ate && depois.pago_ate > new Date()
			? `O mês já pago continua valendo até ${data(depois.pago_ate)}.`
			: 'Se quiser voltar, é só assinar de novo no site ou no balcão.',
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
	// Pix pendente vencido já foi conferido no Mercado Pago (conciliarPixVencidos, antes desta faxina); o que sobrar
	// sem resposta há um dia sai como expirado
	await db`UPDATE mp_pagamento SET status = 'EXPIRADO', atualizado_em = now() WHERE status = 'PENDENTE' AND expira_em < now() - interval '1 day'`;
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
			await avisar(m.email, venceu ? 'Sua assinatura Jokenpo venceu' : 'Pix da sua assinatura Jokenpo', [
				`Oi, ${primeiroNome(m.nome)}! ${venceu ? `Seu mês venceu em ${data(m.pago_ate!)}.` : `Seu mês vence em ${data(m.pago_ate!)}.`}`,
				`Para continuar${plano ? ` (${plano.nome}, ${brl(plano.precoCentavos)})` : ''}, é só gerar o Pix por este link:`,
				linkDaConta(m.id, segredo),
				'Este link substitui os dos e-mails anteriores. Se já pagou na loja, pode ignorar este e-mail. Para não receber mais, cancele pelo mesmo link.',
			]);
			await db`UPDATE membro SET token_hash = ${hash}, lembrete_em = now() WHERE id = ${m.id}`;
			lembretes++;
		} catch (error) {
			console.error('[assinaturas] lembrete não saiu', m.id, error instanceof Error ? error.message : error);
		}
	}
	return { lembretes, cadastrosApagados: apagados.count };
}
