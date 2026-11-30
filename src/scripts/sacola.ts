/**
 * Sacola e pedido guardados no navegador (localStorage), usados pela /loja e pela página do produto.
 * Tudo que vem do localStorage ou da API passa por um guarda: dado corrompido ou de uma versão antiga
 * vira "vazio", nunca um erro na página.
 */

/** A bag line. Name and price are kept from when it was added, for the checkout summary (the server re-prices). */
export type Line = { id: string; qty: number; title?: string; price?: number };

/** Latest checkout order of this browser (the bag drawer and the checkout page link back to it). */
export type SavedOrder = { id: string; numero: number };

export const SACOLA_KEY = 'jokenpo:sacola';
export const PEDIDO_KEY = 'jokenpo:pedido';

const objeto = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export const ehLinha = (v: unknown): v is Line =>
	objeto(v) &&
	typeof v.id === 'string' &&
	v.id.length > 0 &&
	Number.isInteger(v.qty) &&
	(v.qty as number) > 0 &&
	(v.title === undefined || typeof v.title === 'string') &&
	(v.price === undefined || Number.isInteger(v.price));

export const ehPedido = (v: unknown): v is SavedOrder =>
	objeto(v) && typeof v.id === 'string' && /^[0-9a-f-]{36}$/i.test(v.id) && Number.isInteger(v.numero);

const ler = (chave: string): unknown => {
	try {
		return JSON.parse(localStorage.getItem(chave) ?? 'null');
	} catch {
		return null; // JSON quebrado ou armazenamento bloqueado
	}
};

const gravar = (chave: string, valor: unknown) => {
	try {
		if (valor === null) localStorage.removeItem(chave);
		else localStorage.setItem(chave, JSON.stringify(valor));
		return true;
	} catch {
		return false; // navegação privada ou armazenamento cheio/bloqueado
	}
};

export const lerSacola = (): Line[] => {
	const v = ler(SACOLA_KEY);
	return Array.isArray(v) ? v.filter(ehLinha) : [];
};
export const BAG_CHANGE_EVENT = 'jokenpo:bag-change';

export function gravarSacola(lines: Line[]): boolean {
	const saved = gravar(SACOLA_KEY, lines);
	if (saved && typeof window !== 'undefined') window.dispatchEvent(new Event(BAG_CHANGE_EVENT));
	return saved;
}

/** Soma uma unidade do produto, até `max`. */
export function adicionarNaSacola(id: string, max: number, info: { title?: string; price?: number } = {}): 'ok' | 'no-maximo' | 'sem-armazenamento' {
	const linhas = lerSacola();
	const linha = linhas.find((l) => l.id === id);
	if (linha && linha.qty >= max) return 'no-maximo';
	if (linha) linha.qty += 1;
	else linhas.push({ id, qty: 1, ...info });
	return gravarSacola(linhas) ? 'ok' : 'sem-armazenamento';
}

export const lerPedido = (): SavedOrder | null => {
	const v = ler(PEDIDO_KEY);
	return ehPedido(v) ? v : null;
};
export const gravarPedido = (pedido: SavedOrder | null) => gravar(PEDIDO_KEY, pedido);

/** Item que faltou no estoque, como a API devolve em `erro.detalhes`. */
export type Falta = { produtoId: string; disponivel: number };
export const ehFalta = (v: unknown): v is Falta => objeto(v) && typeof v.produtoId === 'string' && Number.isInteger(v.disponivel);

/** Estoque ao vivo de `/api/pdv/estoque`. */
export type EstoqueAoVivo = { produtoId: string; disponivel: number; precoCentavos?: number };
export const ehEstoque = (v: unknown): v is EstoqueAoVivo =>
	ehFalta(v) && ((v as Record<string, unknown>).precoCentavos === undefined || Number.isInteger((v as Record<string, unknown>).precoCentavos));

/** Erro padrão das rotas `/api/pdv/*`. */
export type ErroApi = { codigo?: string; mensagem?: string; detalhes?: unknown };
export const erroDa = (data: unknown): ErroApi | undefined =>
	objeto(data) && objeto(data.erro)
		? {
				codigo: typeof data.erro.codigo === 'string' ? data.erro.codigo : undefined,
				mensagem: typeof data.erro.mensagem === 'string' ? data.erro.mensagem : undefined,
				detalhes: data.erro.detalhes,
			}
		: undefined;
