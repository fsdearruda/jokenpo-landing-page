import { describe, expect, it } from 'vitest';
import { cpfValido, hashSegredo, membroPrincipal, novoPagoAte, novoSegredo, podePagarPix, precisaLembrete, somarUmMes, validarAssinatura } from './membros';

const planos = [1, 2, 3].map((nivel) => ({ nivel, nome: `Assinatura ${nivel}`, precoCentavos: 6000 * nivel, inscricoes: 4 * nivel, consumacaoCentavos: 1000 * nivel, descontoBp: nivel === 3 ? 500 : 0 }));
const valido = { nivel: 2, forma: 'PIX', nome: ' Bia  Lima ', cpf: '529.982.247-25', email: 'Bia@Exemplo.com', telefone: '(84) 99999-0000', aceite: true };

describe('formulário de assinatura', () => {
	it('limpa os dados', () => {
		expect(validarAssinatura(valido, planos)).toEqual({ ok: true, dados: { nivel: 2, forma: 'PIX', nome: 'Bia Lima', cpf: '52998224725', email: 'bia@exemplo.com', telefone: '84999990000' } });
	});
	it.each([
		['plano inexistente', { nivel: 9 }, 'nivel'],
		['forma estranha', { forma: 'BOLETO' }, 'forma'],
		['CPF errado', { cpf: '529.982.247-24' }, 'cpf'],
		['CPF repetido', { cpf: '111.111.111-11' }, 'cpf'],
		['e-mail', { email: 'bia' }, 'email'],
		['telefone sem DDD', { telefone: '99999-0000' }, 'telefone'],
		['sem aceite', { aceite: false }, 'aceite'],
	])('recusa %s', (_, sobre, campo) => {
		const r = validarAssinatura({ ...valido, ...sobre }, planos);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.campo).toBe(campo);
	});
	it('CPF', () => {
		expect(cpfValido('52998224725')).toBe(true);
		expect(cpfValido('11144477735')).toBe(true);
		expect(cpfValido('12345678900')).toBe(false);
	});
});

describe('segredos de acesso', () => {
	it('cada segredo é único e o banco guarda só o hash', () => {
		const a = novoSegredo();
		const b = novoSegredo();
		expect(a.segredo).not.toBe(b.segredo);
		expect(a.hash).toBe(hashSegredo(a.segredo));
		expect(a.hash).not.toContain(a.segredo);
	});
});

describe('assinatura mostrada na conta', () => {
	const m = (status: 'ATIVA' | 'PENDENTE' | 'CANCELADA', criadoEm: string) => ({ status, criadoEm });
	it('ativa primeiro, depois pendente, depois a cancelada mais recente', () => {
		expect(membroPrincipal([m('CANCELADA', '2026-01-01'), m('ATIVA', '2025-01-01'), m('PENDENTE', '2026-02-01')])?.status).toBe('ATIVA');
		expect(membroPrincipal([m('CANCELADA', '2026-01-01'), m('PENDENTE', '2025-01-01')])?.status).toBe('PENDENTE');
		expect(membroPrincipal([m('CANCELADA', '2025-01-01'), m('CANCELADA', '2026-01-01')])?.criadoEm).toBe('2026-01-01');
		expect(membroPrincipal([])).toBeNull();
	});
});

describe('mensalidade', () => {
	const d = (iso: string) => new Date(iso);
	it('soma um mês no fuso da loja', () => {
		expect(somarUmMes(d('2026-01-31T13:00:00Z')).toISOString()).toBe('2026-02-28T13:00:00.000Z');
	});
	it('pagamento adiantado emenda no fim', () => {
		expect(novoPagoAte(d('2026-12-10T13:00:00Z'), d('2026-12-07T13:00:00Z')).toISOString()).toBe('2027-01-10T13:00:00.000Z');
		expect(novoPagoAte(d('2026-12-10T13:00:00Z'), d('2026-12-20T13:00:00Z')).toISOString()).toBe('2027-01-20T13:00:00.000Z');
		expect(novoPagoAte(null, d('2026-12-20T13:00:00Z')).toISOString()).toBe('2027-01-20T13:00:00.000Z');
	});
	it('next month by Pix: payable while the current month runs, at most one month ahead', () => {
		const agora = d('2026-12-01T12:00:00Z');
		expect(podePagarPix(null, agora)).toBe(true);
		expect(podePagarPix(d('2026-12-05T12:00:00Z'), agora)).toBe(true);
		// paying early: the next month can be paid while the current one runs, not two months ahead
		expect(podePagarPix(d('2026-12-20T12:00:00Z'), agora)).toBe(true);
		expect(podePagarPix(d('2027-01-20T12:00:00Z'), agora)).toBe(false);
	});
	it('um lembrete por vencimento', () => {
		const agora = d('2026-12-01T12:00:00Z');
		const pagoAte = d('2026-12-04T12:00:00Z');
		expect(precisaLembrete({ pagoAte, lembreteEm: null }, agora)).toBe(true);
		expect(precisaLembrete({ pagoAte, lembreteEm: d('2026-11-30T12:00:00Z') }, agora)).toBe(false);
		expect(precisaLembrete({ pagoAte, lembreteEm: d('2026-11-01T12:00:00Z') }, agora)).toBe(true);
		expect(precisaLembrete({ pagoAte: d('2026-12-20T12:00:00Z'), lembreteEm: null }, agora)).toBe(false);
		expect(precisaLembrete({ pagoAte: d('2026-11-01T12:00:00Z'), lembreteEm: null }, agora)).toBe(false); // venceu há mais de 10 dias
	});
});
