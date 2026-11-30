/**
 * Contrato da integração com o PDV (ponto de venda).
 *
 * Checkout (pay-first, the current flow):
 * 0. `AGUARDANDO_PAGAMENTO`: created by the checkout; the site holds the units for `MINUTOS_PARA_PAGAR` while the
 *    customer pays at Mercado Pago. Nothing goes to the store PC yet. Not paid in time: `EXPIRADO`.
 *    Paid: `PAGO` right away (the store PC then takes the stock; sold out there = refund and `RECUSADO`).
 *
 * Older flow (store confirms first, then the customer pays), still understood for orders created before:
 * 1. `AGUARDANDO_CONFIRMACAO`: criado aqui; a loja ainda não conferiu o estoque
 *    (o PC da loja pode estar desligado ou sem internet). As unidades ficam seguras no site.
 * 2. O PC da loja recebe o pedido e separa o estoque: `PAGAMENTO_PENDENTE`, com 48 h para
 *    pagar pelo WhatsApp. Sem estoque: `RECUSADO`.
 * 3. A loja registra o pagamento no PDV: `PAGO`. Na retirada: `ENTREGUE`.
 *    Sem pagamento em 48 h: `EXPIRADO`. A loja pode cancelar: `CANCELADO`.
 */

import { MAX_ITENS_POR_PEDIDO, type CartaFoto, type PromocaoFoto } from './sync';

export type StatusPedido =
	| 'AGUARDANDO_PAGAMENTO'
	| 'AGUARDANDO_CONFIRMACAO'
	| 'PAGAMENTO_PENDENTE'
	| 'PAGO'
	| 'ENTREGUE'
	| 'RECUSADO'
	| 'CANCELADO'
	| 'EXPIRADO';

export interface EstoqueItem {
	produtoId: string;
	disponivel: number;
	precoCentavos: number;
}

/** Produto do catálogo vindo do PDV (marcado em Cadastros → Site). */
export interface ProdutoCatalogo extends EstoqueItem {
	sku: string | null;
	nome: string;
	categoria: string | null;
	grupo: string | null;
	/** Promoção do PDV vigente no site (só enquanto `terminaEm` não passou). */
	promocao?: PromocaoPdv | null;
	/** Conteúdo da vitrine editado no PDV (vazio enquanto o PDV não mandar). */
	nomeSite?: string | null;
	descricao?: string | null;
	slug?: string | null;
	destaque?: boolean;
	fotos?: string[];
	ordemGrupo?: number | null;
	/** Só carta avulsa: jogo, coleção, condição, idioma… */
	carta?: CartaFoto | null;
}

/** Promoção criada no PDV: o preço promocional já está em `precoCentavos`. */
export type PromocaoPdv = PromocaoFoto;

export interface ItemPedidoInput {
	produtoId: string;
	quantidade: number;
}

export interface CriarPedidoInput {
	itens: ItemPedidoInput[];
	nomeContato: string;
	telefoneContato: string;
	/** Required by Mercado Pago for the payer; the receipt goes there. */
	emailContato: string;
}

export interface ItemPedido {
	produtoId: string;
	descricao: string;
	quantidade: number;
	precoUnitarioCentavos: number;
	totalCentavos: number;
}

/** Visão pública de um pedido. Telefone e nome nunca voltam completos. */
export interface PedidoPublico {
	id: string;
	numero: number;
	status: StatusPedido;
	itens: ItemPedido[];
	totalCentavos: number;
	nomeContato: string;
	telefoneContato: string;
	/** Prazo para pagar (só depois que a loja confirma o estoque). */
	validoAte: string | null;
	motivo: string | null;
	criadoEm: string;
	/** Desconto no Pix (centésimos de %) do momento do pedido; null = pedido antigo (vale o desconto atual). */
	descontoPixBp: number | null;
	/** Coupon discount applied to the order in basis points, if any. */
	couponBp?: number | null;
	/** Total no Pix confirmado pela loja (o que o site cobra online). null = a loja ainda não mandou. */
	totalPixCentavos?: number | null;
	/** Dá para pagar no Pix pelo site agora (loja separou, pagamento online ligado, prazo com folga). */
	pagavelOnline?: boolean;
	/** Checkout order: until when it can still be paid (the units are held until then). */
	pagarAte?: string | null;
}

export type PdvErrorCode =
	| 'ITEM_INVALIDO'
	| 'ESTOQUE_INSUFICIENTE'
	| 'CONTATO_INVALIDO'
	| 'DADOS_INVALIDOS'
	| 'PEDIDO_NAO_ENCONTRADO'
	| 'STATUS_INVALIDO'
	| 'LIMITE_PEDIDOS'
	| 'LOJA_OFFLINE'
	| 'PAGAMENTO_RECUSADO'
	| 'NAO_AUTORIZADO';

export class PdvError extends Error {
	constructor(
		public code: PdvErrorCode,
		message: string,
		public status = 400,
		public details?: unknown,
	) {
		super(message);
	}
}

/** Operações que o site precisa do PDV (implementadas pela ponte no Postgres, `cloud.ts`). */
export interface PdvClient {
	listarEstoque(): Promise<EstoqueItem[]>;
	listarCatalogo(): Promise<ProdutoCatalogo[]>;
	/** Produto pelo endereço da página (/loja/<slug>); `null` se não existe ou saiu da vitrine. */
	buscarPorSlug(slug: string): Promise<ProdutoCatalogo | null>;
	/** `origem.ipHash` (hash do IP, nunca o IP) limita pedidos em aberto por aparelho. */
	criarPedido(input: CriarPedidoInput, origem?: { ipHash?: string; accountRequested?: boolean; coupon?: { code: unknown; customer: string } }): Promise<PedidoPublico>;
	/** `aceitaPagamentoOnline`: o Mercado Pago está configurado (o pedido diz se dá para pagar no Pix pelo site). */
	buscarPedido(id: string, aceitaPagamentoOnline?: boolean): Promise<PedidoPublico>;
}

// ─── Regras do pedido ───────────────────────────────────

// Limites e prazos do protocolo: definidos no contrato (cópia do PDV, ver scripts/sync-contract.mjs)
export { MAX_ITENS_POR_PEDIDO, MAX_QUANTIDADE_POR_ITEM, PRAZO_CONFIRMACAO_HORAS, PRAZO_PAGAMENTO_HORAS } from './sync';
/** How long a checkout order holds the units while the customer pays (the Pix lasts 30 min). */
export const MINUTOS_PARA_PAGAR = 35;
/** Pedidos em aberto (aguardando a loja ou o pagamento) por WhatsApp e por IP. */
export const MAX_ABERTOS_POR_TELEFONE = 2;
export const MAX_ABERTOS_POR_IP = 3;

/** Valida nome, WhatsApp e itens; devolve os dados limpos e os itens agrupados por produto. */
export function validarPedido(input: CriarPedidoInput) {
	const nome = String(input.nomeContato ?? '').trim().replace(/\s+/g, ' ');
	let telefone = String(input.telefoneContato ?? '').replace(/\D/g, '');
	if (telefone.length >= 12 && telefone.startsWith('55')) telefone = telefone.slice(2);
	if (nome.length < 2 || nome.length > 80) {
		throw new PdvError('CONTATO_INVALIDO', 'Informe um nome com 2 a 80 caracteres.', 400, { campo: 'nome' });
	}
	if (!/^[1-9]{2}9?\d{8}$/.test(telefone)) {
		throw new PdvError('CONTATO_INVALIDO', 'Informe um telefone ou WhatsApp com DDD.', 400, { campo: 'telefone' });
	}
	const email = String(input.emailContato ?? '').trim().toLowerCase();
	if (email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
		throw new PdvError('CONTATO_INVALIDO', 'Informe um e-mail válido.', 400, { campo: 'email' });
	}
	if (!Array.isArray(input.itens) || input.itens.length === 0) {
		throw new PdvError('ITEM_INVALIDO', 'A sacola está vazia.');
	}
	const quantidades = new Map<string, number>();
	for (const item of input.itens) {
		const qtd = Number(item?.quantidade);
		const id = typeof item?.produtoId === 'string' ? item.produtoId : '';
		if (!id || id.length > 64 || !Number.isInteger(qtd) || qtd < 1) {
			throw new PdvError('ITEM_INVALIDO', 'Item inválido na sacola.', 400, { produtoId: item?.produtoId });
		}
		quantidades.set(id, (quantidades.get(id) ?? 0) + qtd);
	}
	if (quantidades.size > MAX_ITENS_POR_PEDIDO) {
		throw new PdvError('ITEM_INVALIDO', `No máximo ${MAX_ITENS_POR_PEDIDO} produtos diferentes por pedido.`);
	}
	return { nome, telefone, email, quantidades };
}

/** Primeiro nome e só os 4 últimos dígitos do telefone: o suficiente para conferir no balcão. */
export const mascararNome = (nome: string) => nome.split(/\s+/)[0];
export const mascararTelefone = (telefone: string) => `•••• ${telefone.slice(-4)}`;
