import { describe, expect, it } from 'vitest';
import { ehEstoque, ehLinha, ehPedido, erroDa } from './sacola';

describe('guardas da sacola', () => {
	it('linha da sacola', () => {
		expect(ehLinha({ id: 'p1', qty: 2 })).toBe(true);
		expect(ehLinha({ id: 'p1', qty: 2, title: 'Shield', price: 2500 })).toBe(true);
		expect(ehLinha({ id: 'p1', qty: 2, price: 'caro' })).toBe(false);
		expect(ehLinha({ id: 'p1', qty: 0 })).toBe(false);
		expect(ehLinha({ id: 'p1', qty: '2' })).toBe(false);
		expect(ehLinha(null)).toBe(false);
	});
	it('último pedido salvo', () => {
		expect(ehPedido({ id: '0b0e8f2a-1c2d-4e5f-8a9b-0c1d2e3f4a5b', numero: 12 })).toBe(true);
		expect(ehPedido({ id: 'a1', numero: 12 })).toBe(false);
		expect(ehPedido({ id: '0b0e8f2a-1c2d-4e5f-8a9b-0c1d2e3f4a5b', numero: '12' })).toBe(false);
	});
	it('estoque ao vivo e erro da API', () => {
		expect(ehEstoque({ produtoId: 'p1', disponivel: 3, precoCentavos: 990 })).toBe(true);
		expect(ehEstoque({ produtoId: 'p1', disponivel: 'muito' })).toBe(false);
		expect(erroDa({ erro: { codigo: 'X', mensagem: 1 } })).toEqual({ codigo: 'X', mensagem: undefined, detalhes: undefined });
		expect(erroDa('quebrado')).toBeUndefined();
	});
});
