/**
 * Regras puras da assinatura de membro no site (testadas em membros.test.ts). O PDV é o dono dos planos, dos
 * ciclos e do uso (inscrições, consumação, desconto); o site só vende, cobra e avisa.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { PlanoFoto } from './pdv/sync';

export type FormaAssinatura = 'CARTAO' | 'PIX';

/** CPF com os dígitos verificadores certos (só números). */
export function cpfValido(cpf: string): boolean {
	if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
	const dv = (n: number) => {
		let soma = 0;
		for (let i = 0; i < n; i++) soma += Number(cpf[i]) * (n + 1 - i);
		const r = (soma * 10) % 11;
		return r === 10 ? 0 : r;
	};
	return dv(9) === Number(cpf[9]) && dv(10) === Number(cpf[10]);
}

export type DadosAssinatura = { nivel: number; forma: FormaAssinatura; nome: string; cpf: string; email: string; telefone: string };

/** Confere o formulário de assinatura. Devolve os dados limpos ou a mensagem do primeiro problema (com o campo). */
/**
 * Checks a sign-up. `formaOpcional`: the checkout's first step (contact details), before the payment method is picked
 * in the payment step; the method then defaults to PIX in the answer and is not used.
 */
export function validarAssinatura(
	bruto: unknown,
	planos: PlanoFoto[],
	opcoes: { formaOpcional?: boolean } = {},
): { ok: true; dados: DadosAssinatura } | { ok: false; campo: string; mensagem: string } {
	const b = (typeof bruto === 'object' && bruto ? bruto : {}) as Record<string, unknown>;
	const nivel = Number(b.nivel);
	if (!planos.some((p) => p.nivel === nivel)) return { ok: false, campo: 'nivel', mensagem: 'Escolha um plano para continuar.' };
	const forma = b.forma === 'CARTAO' || b.forma === 'PIX' ? b.forma : opcoes.formaOpcional ? 'PIX' : null;
	if (!forma) return { ok: false, campo: 'forma', mensagem: 'Escolha como deseja pagar.' };
	const nome = String(b.nome ?? '').trim().replace(/\s+/g, ' ');
	if (nome.length < 2 || nome.length > 80) return { ok: false, campo: 'nome', mensagem: 'Informe seu nome completo.' };
	const cpf = String(b.cpf ?? '').replace(/\D/g, '');
	if (!cpfValido(cpf)) return { ok: false, campo: 'cpf', mensagem: 'Informe um CPF válido com 11 dígitos.' };
	const email = String(b.email ?? '').trim().toLowerCase();
	if (email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, campo: 'email', mensagem: 'Informe um e-mail válido.' };
	let telefone = String(b.telefone ?? '').replace(/\D/g, '');
	if (telefone.length >= 12 && telefone.startsWith('55')) telefone = telefone.slice(2);
	if (!/^[1-9]{2}9?\d{8}$/.test(telefone)) return { ok: false, campo: 'telefone', mensagem: 'Informe um celular válido com DDD.' };
	if (b.aceite !== true) return { ok: false, campo: 'aceite', mensagem: 'Confirme os termos da assinatura para continuar.' };
	return { ok: true, dados: { nivel, forma, nome, cpf, email, telefone } };
}

// ─── Segredos de acesso ─────────────────────────────────

/** Random secret for access links and sessions. Only its hash is stored. */
export function novoSegredo() {
	const segredo = randomBytes(24).toString('base64url');
	return { segredo, hash: hashSegredo(segredo) };
}
export const hashSegredo = (segredo: string) => createHash('sha256').update(segredo).digest('hex');

// ─── Mensalidade ────────────────────────────────────────

/** America/Fortaleza: UTC−3, sem horário de verão (mesma conta do PDV, src/lib/assinatura.ts lá). */
const FUSO_MS = 3 * 3_600_000;
export function somarUmMes(d: Date): Date {
	const local = new Date(d.getTime() - FUSO_MS);
	const ano = local.getUTCFullYear();
	const mes = local.getUTCMonth();
	const ultimoDia = new Date(Date.UTC(ano, mes + 2, 0)).getUTCDate();
	const alvo = new Date(local);
	alvo.setUTCFullYear(ano, mes + 1, Math.min(local.getUTCDate(), ultimoDia));
	return new Date(alvo.getTime() + FUSO_MS);
}

/** Pago até depois de mais uma mensalidade: emenda no fim do que já está pago, ou começa agora. */
export const novoPagoAte = (pagoAte: Date | null, pagoEm: Date) => somarUmMes(pagoAte && pagoAte > pagoEm ? pagoAte : pagoEm);

/** Dias antes do vencimento em que o Pix do mês seguinte já pode ser pago (e o lembrete sai). */
export const DIAS_ANTES_DO_VENCIMENTO = 5;

/** Paying ahead: at most one month beyond the one running (the current month paid, the next one can be paid now). */
export const DIAS_PAGAMENTO_ANTECIPADO = 32;

/** Monthly Pix: can the member pay the next month now? Never paid, expired, or at most one month already paid ahead. */
export function podePagarPix(pagoAte: Date | null, agora = new Date()) {
	return !pagoAte || pagoAte.getTime() - agora.getTime() <= DIAS_PAGAMENTO_ANTECIPADO * 86_400_000;
}

/** Lembrete do Pix: vence em até 5 dias (ou venceu há menos de 10) e ainda não foi lembrado neste vencimento. */
export function precisaLembrete(m: { pagoAte: Date | null; lembreteEm: Date | null }, agora = new Date()) {
	if (!m.pagoAte) return false;
	const faltaMs = m.pagoAte.getTime() - agora.getTime();
	if (faltaMs > DIAS_ANTES_DO_VENCIMENTO * 86_400_000 || faltaMs < -10 * 86_400_000) return false;
	// um lembrete por vencimento: o último foi antes da janela deste
	return !m.lembreteEm || m.lembreteEm.getTime() < m.pagoAte.getTime() - DIAS_ANTES_DO_VENCIMENTO * 86_400_000;
}

// ─── Overview ───────────────────────────────────────────

type MembroResumo = { status: 'PENDENTE' | 'ATIVA' | 'CANCELADA'; criadoEm: Date | string };

/** The subscription to show when an e-mail has several: active first, then pending, then the latest cancelled. */
export function membroPrincipal<T extends MembroResumo>(membros: T[]): T | null {
	const ordem = { ATIVA: 0, PENDENTE: 1, CANCELADA: 2 } as const;
	return [...membros].sort((a, b) => ordem[a.status] - ordem[b.status] || new Date(b.criadoEm).getTime() - new Date(a.criadoEm).getTime())[0] ?? null;
}
