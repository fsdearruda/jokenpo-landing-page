/**
 * Regras puras da assinatura de membro no site (testadas em membros.test.ts). O PDV é o dono dos planos, dos
 * ciclos e do uso (inscrições, consumação, desconto); o site só vende, cobra e avisa.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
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
export function validarAssinatura(bruto: unknown, planos: PlanoFoto[]): { ok: true; dados: DadosAssinatura } | { ok: false; campo: string; mensagem: string } {
	const b = (typeof bruto === 'object' && bruto ? bruto : {}) as Record<string, unknown>;
	const nivel = Number(b.nivel);
	if (!planos.some((p) => p.nivel === nivel)) return { ok: false, campo: 'nivel', mensagem: 'Escolha um plano para continuar.' };
	const forma = b.forma === 'CARTAO' || b.forma === 'PIX' ? b.forma : null;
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

// ─── Link "minha assinatura" ────────────────────────────

/** Segredo do link enviado por e-mail. No banco fica só o hash. */
export function novoSegredo() {
	const segredo = randomBytes(24).toString('base64url');
	return { segredo, hash: hashSegredo(segredo) };
}
export const hashSegredo = (segredo: string) => createHash('sha256').update(segredo).digest('hex');
export function segredoConfere(segredo: string | null | undefined, hash: string) {
	if (!segredo || segredo.length > 64) return false;
	const a = Buffer.from(hashSegredo(segredo));
	const b = Buffer.from(hash);
	return a.length === b.length && timingSafeEqual(a, b);
}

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

/** Pix mensal: pode pagar a próxima mensalidade? (nunca pagou, venceu, ou vence em até 5 dias). */
export function podePagarPix(pagoAte: Date | null, agora = new Date()) {
	return !pagoAte || pagoAte.getTime() - agora.getTime() <= DIAS_ANTES_DO_VENCIMENTO * 86_400_000;
}

/** Lembrete do Pix: vence em até 5 dias (ou venceu há menos de 10) e ainda não foi lembrado neste vencimento. */
export function precisaLembrete(m: { pagoAte: Date | null; lembreteEm: Date | null }, agora = new Date()) {
	if (!m.pagoAte) return false;
	const faltaMs = m.pagoAte.getTime() - agora.getTime();
	if (faltaMs > DIAS_ANTES_DO_VENCIMENTO * 86_400_000 || faltaMs < -10 * 86_400_000) return false;
	// um lembrete por vencimento: o último foi antes da janela deste
	return !m.lembreteEm || m.lembreteEm.getTime() < m.pagoAte.getTime() - DIAS_ANTES_DO_VENCIMENTO * 86_400_000;
}
