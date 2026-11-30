import { COUPON_ORDER_CONTRACT, couponError, readCoupon, releaseOrderCoupon, reserveCoupon } from '../coupons';
import { couponTotal } from './sync';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { sql } from '../db';
import { pixPrice } from '../catalog';
import { calcularDemanda, disponivelNoSite, expirouSemConfirmacao, expirouSemPagamento, lojaOffline, podeMudarStatus, promocaoVigente } from './estoque';
import { apagarFotos } from './fotos';
import type { CartaFoto, ComponenteKit, EnvioEstoque, PromocaoFoto, RespostaEstoque, ResultadoEvento, StatusPedidoSite } from './sync';
import {
	MAX_ABERTOS_POR_IP,
	MAX_ABERTOS_POR_TELEFONE,
	MAX_QUANTIDADE_POR_ITEM,
	MINUTOS_PARA_PAGAR,
	PRAZO_CONFIRMACAO_HORAS,
	PdvError,
	mascararNome,
	mascararTelefone,
	validarPedido,
	type CriarPedidoInput,
	type EstoqueItem,
	type PdvClient,
	type PedidoPublico,
	type ProdutoCatalogo,
	type StatusPedido,
} from './types';

/**
 * PDV real, através da ponte no Postgres (docs/plano-api-pdv.md).
 *
 * O PC da loja envia o estoque e busca os pedidos; aqui o site só lê a cópia e enfileira.
 * Enquanto a loja não confirma um pedido, as unidades dele ficam descontadas da vitrine:
 *
 *   disponível no site = disponível no PDV − pedidos ainda não refletidos na última foto do PDV
 *
 * "Ainda não refletido" = evento depois de `pdv_sync.eventos_aplicados_ate` e pedido não recusado,
 * cancelado ou expirado. Quando a foto que já inclui a reserva chega, a conta não desconta duas vezes.
 */

type Tx = postgres.Sql | postgres.TransactionSql;
type LinhaPedido = {
	id: string;
	numero: number;
	status: StatusPedido;
	itens: PedidoPublico['itens'];
	total_centavos: number;
	coupon_bp: number | null;
	nome_contato: string;
	telefone_contato: string;
	email_contato: string | null;
	valido_ate: Date | null;
	motivo: string | null;
	criado_em: Date;
	desconto_pix_bp: number | null;
	total_pix_centavos: number | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LinhaProduto = {
	produto_id: string;
	sku: string | null;
	nome: string;
	categoria: string | null;
	grupo: string | null;
	preco_centavos: number;
	disponivel: number;
	componentes: ComponenteKit[] | null;
	promocao?: PromocaoFoto | null;
	nome_site?: string | null;
	descricao?: string | null;
	slug?: string | null;
	destaque?: boolean;
	fotos?: string[];
	ordem_grupo?: number | null;
	carta?: CartaFoto | null;
};

/**
 * Unidades pedidas no site que a última foto do PDV ainda não inclui, por produto.
 * Kit conta nos componentes (é deles que o PDV separa o estoque).
 */
async function demandaPendente(tx: Tx) {
	const [pedidos, kits] = await Promise.all([
		tx<{ itens: { produtoId: string; quantidade: number }[] }[]>`
			SELECT itens FROM pdv_pedido
			WHERE (status = 'AGUARDANDO_PAGAMENTO' AND criado_em > now() - make_interval(mins => ${MINUTOS_PARA_PAGAR}))
				OR (status NOT IN ('AGUARDANDO_PAGAMENTO', 'RECUSADO', 'CANCELADO', 'EXPIRADO')
					AND NOT (status = 'AGUARDANDO_CONFIRMACAO' AND criado_em < now() - make_interval(hours => ${PRAZO_CONFIRMACAO_HORAS}))
					AND evento_id > (SELECT eventos_aplicados_ate FROM pdv_sync WHERE id = 1))`,
		tx<{ produto_id: string; componentes: ComponenteKit[] }[]>`SELECT produto_id, componentes FROM pdv_produto WHERE componentes IS NOT NULL`,
	]);
	return calcularDemanda(pedidos, new Map(kits.map((k) => [k.produto_id, k.componentes])));
}

/**
 * Pedido que a loja não confirmou em 72 h expira aqui e para de segurar unidades.
 * Se o PC da loja receber esse evento depois, ele também não separa nada (ver PDV).
 * As leituras públicas não gravam: `demandaPendente` e `publico` já tratam o pedido vencido como expirado,
 * e a faxina diária (`manutencao`) grava o status.
 */
async function expirarNaoConfirmados(tx: Tx) {
	await tx`
		UPDATE pdv_pedido SET status = 'EXPIRADO', motivo = 'A loja não confirmou a tempo', atualizado_em = now()
		WHERE status = 'AGUARDANDO_CONFIRMACAO' AND criado_em < now() - make_interval(hours => ${PRAZO_CONFIRMACAO_HORAS})`;
	// checkout orders not paid in time stop holding units (a late approval still goes to the store, see pagamentos.ts)
	await tx`
		UPDATE pdv_pedido SET status = 'EXPIRADO', motivo = ${MOTIVO_NAO_PAGO}, atualizado_em = now()
		WHERE status = 'AGUARDANDO_PAGAMENTO' AND criado_em < now() - make_interval(mins => ${MINUTOS_PARA_PAGAR})`;
}
export const MOTIVO_NAO_PAGO = 'Pagamento não concluído a tempo';

const COLUNAS_CATALOGO =
	'produto_id, sku, nome, categoria, grupo, preco_centavos, disponivel, componentes, promocao, nome_site, descricao, slug, destaque, fotos, ordem_grupo, carta';

const paraCatalogo = (p: LinhaProduto, demanda: Map<string, number>): ProdutoCatalogo => ({
	produtoId: p.produto_id,
	sku: p.sku,
	nome: p.nome,
	categoria: p.categoria,
	grupo: p.grupo,
	precoCentavos: p.preco_centavos,
	disponivel: disponivelNoSite(p, demanda),
	promocao: promocaoVigente(p.promocao),
	nomeSite: p.nome_site ?? null,
	descricao: p.descricao ?? null,
	slug: p.slug ?? null,
	destaque: p.destaque ?? false,
	fotos: p.fotos ?? [],
	ordemGrupo: p.ordem_grupo ?? null,
	carta: p.carta ?? null,
});

/** Pagar no Pix pelo site: só com a loja já tendo separado o estoque e tempo de sobra até o prazo dela. */
export const MARGEM_PAGAMENTO_MIN = 35;
export function pagavelOnline(p: Pick<LinhaPedido, 'status' | 'total_pix_centavos' | 'valido_ate'>, aceita: boolean, agora = Date.now()) {
	return (
		aceita &&
		p.status === 'PAGAMENTO_PENDENTE' &&
		(p.total_pix_centavos ?? 0) > 0 &&
		(!p.valido_ate || p.valido_ate.getTime() - agora > MARGEM_PAGAMENTO_MIN * 60_000)
	);
}

const publico = (p: LinhaPedido, aceitaPagamentoOnline = false): PedidoPublico => {
	const naoConfirmado = expirouSemConfirmacao(p.status, p.criado_em, PRAZO_CONFIRMACAO_HORAS);
	const naoPago = expirouSemPagamento(p.status, p.criado_em, MINUTOS_PARA_PAGAR);
	const vencido = naoConfirmado || naoPago;
	return {
	id: p.id,
	numero: p.numero,
	status: vencido ? 'EXPIRADO' : p.status,
	itens: p.itens,
	totalCentavos: p.total_centavos,
	nomeContato: mascararNome(p.nome_contato),
	telefoneContato: mascararTelefone(p.telefone_contato),
	validoAte: p.valido_ate?.toISOString() ?? null,
	motivo: naoPago ? MOTIVO_NAO_PAGO : naoConfirmado ? 'A loja não confirmou a tempo' : p.motivo,
	criadoEm: p.criado_em.toISOString(),
	descontoPixBp: p.desconto_pix_bp,
	couponBp: p.coupon_bp,
	totalPixCentavos: p.total_pix_centavos,
	pagavelOnline: !vencido && pagavelOnline(p, aceitaPagamentoOnline),
	pagarAte: p.status === 'AGUARDANDO_PAGAMENTO' ? new Date(p.criado_em.getTime() + MINUTOS_PARA_PAGAR * 60_000).toISOString() : null,
	};
};

class CloudPdv implements PdvClient {
	async listarCatalogo(): Promise<ProdutoCatalogo[]> {
		const db = sql();
		const [produtos, demanda] = await Promise.all([
			db<LinhaProduto[]>`
				SELECT ${db.unsafe(COLUNAS_CATALOGO)} FROM pdv_produto WHERE visivel ORDER BY grupo, nome`,
			demandaPendente(db),
		]);
		return produtos.map((p) => paraCatalogo(p, demanda));
	}

	/** Produto visível pelo endereço da página dele (/loja/<slug>). */
	async buscarPorSlug(slug: string): Promise<ProdutoCatalogo | null> {
		const db = sql();
		const [linha] = await db<LinhaProduto[]>`SELECT ${db.unsafe(COLUNAS_CATALOGO)} FROM pdv_produto WHERE visivel AND slug = ${slug} LIMIT 1`;
		if (!linha) return null;
		return paraCatalogo(linha, await demandaPendente(db));
	}

	async listarEstoque(): Promise<EstoqueItem[]> {
		return (await this.listarCatalogo()).map(({ produtoId, disponivel, precoCentavos }) => ({ produtoId, disponivel, precoCentavos }));
	}

	/**
	 * Checkout: creates the order waiting for payment (no event for the store PC yet; it goes with the approved
	 * payment, see pagamentos.ts `aprovar`). The units are held on the site for MINUTOS_PARA_PAGAR.
	 */
	async criarPedido(input: CriarPedidoInput, origem?: { ipHash?: string; accountRequested?: boolean; coupon?: { code: unknown; customer: string } }): Promise<PedidoPublico> {
		const { nome, telefone, email, quantidades } = validarPedido(input);
		const ids = [...quantidades.keys()];
		const ipHash = origem?.ipHash ?? null;
		return sql().begin(async (tx) => {
			// Uma linha só trava todas as criações de pedido e os envios do PDV: sem corrida pela última unidade
			const [sync] = await tx<{ ultimo_contato_em: Date | null; ultimo_estoque_em: Date | null; desconto_pix_bp: number | null; versao_pdv: number | null }[]>`
				SELECT ultimo_contato_em, ultimo_estoque_em, desconto_pix_bp, versao_pdv FROM pdv_sync WHERE id = 1 FOR UPDATE`;
			// A página pode estar em cache de antes da queda: confere aqui também
			if (lojaOffline({ vistaEm: sync?.ultimo_contato_em ?? null, estoqueEm: sync?.ultimo_estoque_em ?? null })) {
				throw new PdvError('LOJA_OFFLINE', 'O sistema da loja está sem conexão agora. Manda o pedido pelo WhatsApp que a gente separa.', 503);
			}
			// the store PC must understand card payments for site orders (contract 3)
			if ((sync?.versao_pdv ?? 0) < 3) {
				throw new PdvError('LOJA_OFFLINE', 'O pagamento pelo site está pausado. Envie seu pedido pelo WhatsApp.', 503);
			}
			await expirarNaoConfirmados(tx);

			// Quem já tem pedidos em aberto não segura mais estoque até pagar ou a loja confirmar
			const [abertos] = await tx<{ por_telefone: number; por_ip: number }[]>`
				SELECT
					count(*) FILTER (WHERE telefone_contato = ${telefone})::int AS por_telefone,
					count(*) FILTER (WHERE ${ipHash}::text IS NOT NULL AND ip_hash = ${ipHash})::int AS por_ip
				FROM pdv_pedido WHERE status IN ('AGUARDANDO_PAGAMENTO', 'AGUARDANDO_CONFIRMACAO', 'PAGAMENTO_PENDENTE')`;
			if (abertos.por_telefone >= MAX_ABERTOS_POR_TELEFONE || abertos.por_ip >= MAX_ABERTOS_POR_IP) {
				throw new PdvError(
					'LIMITE_PEDIDOS',
					'Você já tem pedidos aguardando pagamento. Conclua um deles ou aguarde.',
					429,
				);
			}
			const produtos = await tx<LinhaProduto[]>`
				SELECT produto_id, sku, nome, categoria, grupo, preco_centavos, disponivel, componentes FROM pdv_produto WHERE visivel AND produto_id = ANY(${ids})`;
			const porId = new Map(produtos.map((p) => [p.produto_id, p]));
			const fora = ids.filter((id) => !porId.has(id));
			if (fora.length) throw new PdvError('ITEM_INVALIDO', 'Um item da sacola saiu da loja. Atualize a página.', 409, fora.map((produtoId) => ({ produtoId, disponivel: 0 })));

			// Confere o pedido como se ele já estivesse na demanda: um kit e um componente avulso no
			// mesmo pedido (ou dois kits com componente em comum) disputam as mesmas unidades
			const demanda = await demandaPendente(tx);
			const livre = (id: string) => disponivelNoSite(porId.get(id)!, demanda);
			const faltando: { produtoId: string; disponivel: number }[] = [];
			for (const [id, qtd] of quantidades) {
				const antes = livre(id);
				if (qtd > MAX_QUANTIDADE_POR_ITEM || qtd > antes) {
					faltando.push({ produtoId: id, disponivel: Math.min(antes, MAX_QUANTIDADE_POR_ITEM) });
					continue;
				}
				const comps = porId.get(id)!.componentes;
				if (comps?.length) for (const c of comps) demanda.set(c.produtoId, (demanda.get(c.produtoId) ?? 0) + c.quantidade * qtd);
				else demanda.set(id, (demanda.get(id) ?? 0) + qtd);
			}
			if (faltando.length) {
				const nomes = faltando.map(({ produtoId }) => porId.get(produtoId)!.nome).join(', ');
				throw new PdvError('ESTOQUE_INSUFICIENTE', `Sem estoque suficiente para: ${nomes}.`, 409, faltando);
			}

			// O preço vem sempre do PDV (a última foto), nunca do navegador
			const itens = [...quantidades].map(([produtoId, quantidade]) => {
				const p = porId.get(produtoId)!;
				return { produtoId, descricao: p.nome, quantidade, precoUnitarioCentavos: p.preco_centavos, totalCentavos: p.preco_centavos * quantidade };
			});
			const id = randomUUID();
			const baseTotal = itens.reduce((s, i) => s + i.totalCentavos, 0);
			// O desconto no Pix do momento fica no pedido: se a loja mudar depois, o cliente paga o que viu
			const descontoPixBp = sync?.desconto_pix_bp ?? null;
			// Pix total item by item, the same rule as the PDV (`totalPix`)
			const basePix = itens.reduce((sum, i) => sum + pixPrice(i.precoUnitarioCentavos, { descontoPixBp: descontoPixBp ?? 0 }) * i.quantidade, 0);
			const requestCoupon = origem?.coupon;
			if (requestCoupon && (sync?.versao_pdv ?? 0) < COUPON_ORDER_CONTRACT) {
				throw couponError('Cupons temporariamente indisponíveis. Tente novamente ou deixe o campo em branco.');
			}
			const coupon = requestCoupon ? await readCoupon(tx, requestCoupon.code) : null;
			if (coupon && requestCoupon) await reserveCoupon(tx, coupon, requestCoupon.customer, { orderId: id });
			const total = coupon ? couponTotal(baseTotal, coupon.discountBp) : baseTotal;
			const totalPix = coupon ? couponTotal(basePix, coupon.discountBp) : basePix;
			// A member's order is listed on their subscription page (matched by e-mail, kept after the contact is masked)
			const [membro] = await tx<{ id: string }[]>`
				SELECT id FROM membro WHERE email <> '' AND lower(email) = lower(${email}) ORDER BY (status = 'ATIVA') DESC, criado_em DESC LIMIT 1`;
			// Listed on the account overview when the e-mail has a store account or the buyer asked for one (see 014)
			const [customer] = membro || origem?.accountRequested
				? []
				: await tx<{ id: string }[]>`SELECT id FROM pdv_customer WHERE email IS NOT NULL AND lower(email) = lower(${email}) LIMIT 1`;
			const accountEmail = membro || customer || origem?.accountRequested ? email.toLowerCase() : null;
			const [pedido] = await tx<LinhaPedido[]>`
				INSERT INTO pdv_pedido (id, status, itens, total_centavos, nome_contato, telefone_contato, email_contato, ip_hash, desconto_pix_bp, total_pix_centavos, membro_id, conta_email, coupon_bp)
				VALUES (${id}, 'AGUARDANDO_PAGAMENTO', ${tx.json(itens)}, ${total}, ${nome}, ${telefone}, ${email}, ${ipHash}, ${descontoPixBp}, ${totalPix}, ${membro?.id ?? null}, ${accountEmail}, ${coupon?.discountBp ?? null})
				RETURNING *`;
			return publico(pedido);
		});
	}

	async buscarPedido(id: string, aceitaPagamentoOnline = false): Promise<PedidoPublico> {
		if (!UUID.test(id)) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
		const [p] = await sql()<(LinhaPedido & { versao_pdv: number | null })[]>`
			SELECT p.*, s.versao_pdv FROM pdv_pedido p, pdv_sync s WHERE p.id = ${id} AND s.id = 1`;
		if (!p) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado.', 404);
		// O PC da loja precisa entender o evento de pagamento (contrato 3) para fechar a venda
		return publico(p, aceitaPagamentoOnline && (p.versao_pdv ?? 0) >= 3);
	}
}

export const cloudPdv: PdvClient = new CloudPdv();

/**
 * Queues PEDIDO_CRIADO for the store PC (once per order) when its payment is approved. Returns the event id.
 * Called inside the approval transaction, with the order row locked.
 */
export async function enfileirarPedido(tx: Tx, pedidoId: string): Promise<string | null> {
	const [p] = await tx<(LinhaPedido & { evento_id: string | null })[]>`SELECT * FROM pdv_pedido WHERE id = ${pedidoId}`;
	if (!p) return null;
	if (p.evento_id) return p.evento_id;
	const [evento] = await tx<{ id: string }[]>`
		INSERT INTO pdv_evento (tipo, pedido_id, payload)
		VALUES ('PEDIDO_CRIADO', ${p.id}, ${tx.json({
			numero: p.numero,
			itens: p.itens.map(({ produtoId, descricao, quantidade, precoUnitarioCentavos }) => ({ produtoId, descricao, quantidade, precoUnitarioCentavos })),
			nomeContato: p.nome_contato,
			telefoneContato: p.telefone_contato,
			...(p.desconto_pix_bp !== null ? { descontoPixBp: p.desconto_pix_bp } : {}),
			...(p.coupon_bp !== null ? { couponBp: p.coupon_bp } : {}),
		})})
		RETURNING id`;
	await tx`UPDATE pdv_pedido SET evento_id = ${evento.id} WHERE id = ${p.id}`;
	return evento.id;
}

/** Desconto no Pix definido no PDV (null = o PDV ainda não mandou: Pix e cartão com o mesmo preço). */
export async function descontoPixDaLoja(): Promise<number | null> {
	const [s] = await sql()<{ desconto_pix_bp: number | null }[]>`SELECT desconto_pix_bp FROM pdv_sync WHERE id = 1`;
	return s?.desconto_pix_bp ?? null;
}

/** Quando o PC da loja falou com o site pela última vez e quando o site aceitou o último estoque dele. */
export async function contatoDaLoja(): Promise<{ vistaEm: Date | null; estoqueEm: Date | null; versaoPdv: number | null }> {
	const [s] = await sql()<{ ultimo_contato_em: Date | null; ultimo_estoque_em: Date | null; versao_pdv: number | null }[]>`
		SELECT ultimo_contato_em, ultimo_estoque_em, versao_pdv FROM pdv_sync WHERE id = 1`;
	return { vistaEm: s?.ultimo_contato_em ?? null, estoqueEm: s?.ultimo_estoque_em ?? null, versaoPdv: s?.versao_pdv ?? null };
}

/** Estado da sincronização para a checagem de saúde (/api/pdv-sync/saude). */
export async function estadoDaSincronizacao() {
	const db = sql();
	const [s] = await db<
		{ ultimo_contato_em: Date | null; ultimo_estoque_em: Date | null; alerta_chave: string; versao_pdv: number | null; pendentes: number; pendente_desde: Date | null; pagamentos: number }[]
	>`
		SELECT s.ultimo_contato_em, s.ultimo_estoque_em, s.alerta_chave, s.versao_pdv, p.pendentes, p.pendente_desde,
			(SELECT count(*)::int FROM mp_pagamento WHERE status = 'ESTORNAR' AND atualizado_em < now() - interval '30 minutes')
				+ (SELECT count(*)::int FROM pdv_evento WHERE tipo = 'ASSINATURA_PAGA' AND resultado->>'status' = 'RECUSADO' AND aplicado_em > now() - interval '7 days') AS pagamentos
		FROM pdv_sync s,
			(SELECT count(*)::int AS pendentes, min(criado_em) AS pendente_desde FROM pdv_evento WHERE aplicado_em IS NULL) p
		WHERE s.id = 1`;
	return {
		vistaEm: s?.ultimo_contato_em ?? null,
		estoqueEm: s?.ultimo_estoque_em ?? null,
		pendentes: s?.pendentes ?? 0,
		pendenteDesde: s?.pendente_desde ?? null,
		alertaChave: s?.alerta_chave ?? '',
		versaoPdv: s?.versao_pdv ?? null,
		pagamentosParaResolver: s?.pagamentos ?? 0,
	};
}

/** Guarda os problemas já avisados por e-mail. */
export async function registrarAlerta(chave: string) {
	await sql()`UPDATE pdv_sync SET alerta_chave = ${chave} WHERE id = 1`;
}

// ─── Lado do PDV (rotas /api/pdv-sync/*) ────────────────

async function atualizarPedido(tx: Tx, p: StatusPedidoSite) {
	const [atual] = await tx<{ status: StatusPedido }[]>`SELECT status FROM pdv_pedido WHERE id = ${p.pedidoId} FOR UPDATE`;
	if (!atual || !podeMudarStatus(atual.status, p.status)) return;
	await tx`
		UPDATE pdv_pedido SET status = ${p.status}, numero_pdv = ${p.numeroPdv}, valido_ate = ${p.validoAte}, motivo = ${p.motivo ?? null}, atualizado_em = now()
			${p.totalPixCentavos !== undefined ? tx`, total_pix_centavos = ${p.totalPixCentavos}` : tx``}
		WHERE id = ${p.pedidoId}`;
}

/** Recebe a foto (completa ou parcial) do estoque e as mudanças de pedidos feitas na loja. */
export async function receberEstoque(envio: EnvioEstoque, versaoPdv: number | null = null): Promise<RespostaEstoque> {
	let fotosRemovidas: string[] = [];
	const resultado = await sql().begin(async (tx) => {
		const [estado] = await tx<{ pdv_seq: string }[]>`SELECT pdv_seq FROM pdv_sync WHERE id = 1 FOR UPDATE`;
		// Só o contador decide, nunca o relógio do PC: envio atrasado e requisição capturada e reenviada têm
		// contador velho. PDV restaurado de backup recebe o contador daqui e pula para ele (ver contrato).
		if (envio.pdvSeq <= Number(estado.pdv_seq)) return { aceito: false, pdvSeq: Number(estado.pdv_seq) };
		const geradoEm = new Date(envio.geradoEm); // só informativo

		const json = (v: unknown) => (v ? (tx.json(v as postgres.JSONValue) as unknown as string) : null);
		if (envio.itens.length) {
			await tx`
				INSERT INTO pdv_produto ${tx(envio.itens.map((i) => ({
					produto_id: i.produtoId, sku: i.sku, nome: i.nome, categoria: i.categoria, grupo: i.grupo,
					preco_centavos: i.precoCentavos, disponivel: i.disponivel, visivel: i.noCatalogo, atualizado_em: i.atualizadoEm,
					componentes: json(i.componentes),
				})))}
				ON CONFLICT (produto_id) DO UPDATE SET
					sku = excluded.sku, nome = excluded.nome, categoria = excluded.categoria, grupo = excluded.grupo,
					preco_centavos = excluded.preco_centavos, disponivel = excluded.disponivel, visivel = excluded.visivel,
					atualizado_em = excluded.atualizado_em, componentes = excluded.componentes, recebido_em = now()`;
		}

		// Campos opcionais: presentes gravam (promocao null limpa o selo); ausentes (PDV antigo) mantêm o que estava salvo
		const comPromocao = envio.itens.filter((i) => i.promocao !== undefined).map((i) => ({ produto_id: i.produtoId, promocao: i.promocao ?? null }));
		if (comPromocao.length) {
			await tx`
				UPDATE pdv_produto p SET promocao = v.promocao
				FROM jsonb_to_recordset(${json(comPromocao)}::jsonb) AS v(produto_id text, promocao jsonb)
				WHERE p.produto_id = v.produto_id`;
		}
		const comConteudo = envio.itens.flatMap((i) => (i.conteudo ? [{ produto_id: i.produtoId, ...i.conteudo }] : []));
		if (comConteudo.length) {
			const antigas = await tx<{ fotos: string[] }[]>`
				SELECT fotos FROM pdv_produto WHERE produto_id = ANY(${comConteudo.map((c) => c.produto_id)})`;
			const novas = new Set(comConteudo.flatMap((c) => c.fotos));
			fotosRemovidas = antigas.flatMap((a) => a.fotos).filter((url) => !novas.has(url));
			await tx`
				UPDATE pdv_produto p SET nome_site = v."nomeSite", descricao = v.descricao, slug = v.slug, destaque = v.destaque,
					fotos = v.fotos, ordem_grupo = v."ordemGrupo", carta = v.carta
				FROM jsonb_to_recordset(${json(comConteudo)}::jsonb)
					AS v(produto_id text, "nomeSite" text, descricao text, slug text, destaque boolean, fotos jsonb, "ordemGrupo" integer, carta jsonb)
				WHERE p.produto_id = v.produto_id`;
		}
		// O preço do PDV é o do cartão; o site mostra o Pix com este desconto (PDV antigo não manda: fica como estava)
		if (envio.loja?.descontoPixBp !== undefined) await tx`UPDATE pdv_sync SET desconto_pix_bp = ${envio.loja.descontoPixBp} WHERE id = 1`;
		// Planos de assinatura à venda (PDV antigo não manda: fica como estava)
		if (envio.loja?.planos !== undefined) await tx`UPDATE pdv_sync SET planos = ${json(envio.loja.planos)} WHERE id = 1`;
		if (envio.loja?.coupons !== undefined) await tx`UPDATE pdv_sync SET site_coupons = ${json(envio.loja.coupons)} WHERE id = 1`;
		// Assinatura do site cancelada no balcão: para de cobrar e de lembrar aqui (o cartão o PDV já cancelou no Mercado Pago)
		if (envio.assinaturasCanceladas?.length) {
			await tx`
				UPDATE membro SET status = 'CANCELADA', mp_link = NULL, atualizado_em = now()
				WHERE id = ANY(${envio.assinaturasCanceladas}::uuid[]) AND status = 'ATIVA'`;
		}
		// Balance of each subscription in its running cycle: the list is complete, so one that is missing has none now
		// (PDV antigo não manda: fica como estava)
		if (envio.saldosAssinaturas !== undefined) {
			const saldos = envio.saldosAssinaturas.map(({ assinaturaId, ...saldo }) => ({ id: assinaturaId, saldo }));
			await tx`UPDATE membro SET saldo = NULL, saldo_em = NULL WHERE saldo IS NOT NULL AND NOT (id = ANY(${saldos.map((x) => x.id)}::uuid[]))`;
			if (saldos.length) {
				await tx`
					UPDATE membro m SET saldo = v.saldo, saldo_em = now()
					FROM jsonb_to_recordset(${json(saldos)}::jsonb) AS v(id uuid, saldo jsonb)
					WHERE m.id = v.id`;
			}
		}
		if (envio.boardgames !== undefined) {
			if (envio.boardgames.length) {
				await tx`
					INSERT INTO pdv_boardgame ${tx(envio.boardgames.map((b) => ({
						id: b.id, slug: b.slug, name: b.name, category: b.category, players: b.players, tag: b.tag,
						publisher: b.publisher, image_url: b.imageUrl, status: b.status, visible_on_site: b.visibleOnSite, sort_order: b.sortOrder,
					})))}
					ON CONFLICT (id) DO UPDATE SET
						slug = excluded.slug, name = excluded.name, category = excluded.category, players = excluded.players,
						tag = excluded.tag, publisher = excluded.publisher, image_url = excluded.image_url,
						status = excluded.status, visible_on_site = excluded.visible_on_site, sort_order = excluded.sort_order,
						updated_at = now()`;
				await tx`UPDATE pdv_boardgame SET visible_on_site = false, updated_at = now() WHERE visible_on_site AND NOT (id = ANY(${envio.boardgames.map((b) => b.id)}))`;
			} else {
				await tx`UPDATE pdv_boardgame SET visible_on_site = false, updated_at = now() WHERE visible_on_site`;
			}
		}
		if (envio.tables !== undefined) {
			if (envio.tables.length) {
				await tx`
					INSERT INTO pdv_table ${tx(envio.tables.map((t) => ({ id: t.id, name: t.name, capacity: t.capacity, active: t.active })))}
					ON CONFLICT (id) DO UPDATE SET name = excluded.name, capacity = excluded.capacity, active = excluded.active, updated_at = now()`;
				await tx`UPDATE pdv_table SET active = false, updated_at = now() WHERE active AND NOT (id = ANY(${envio.tables.map((t) => t.id)}))`;
			} else {
				await tx`UPDATE pdv_table SET active = false, updated_at = now() WHERE active`;
			}
		}
		if (envio.customers !== undefined) {
			const incomingHashes = new Set(envio.customers.map((c) => c.cpfHash));
			const pendingSignups = await tx<{ id: string; cpf_hash: string; first_name: string; email: string | null; phone_last4: string | null; has_phone: boolean }[]>`
				SELECT id, cpf_hash, first_name, email, phone_last4, has_phone FROM pdv_customer WHERE id LIKE 'site-%'`;
			const localEmails = new Map(
				(await tx<{ cpf_hash: string; email: string }[]>`SELECT cpf_hash, email FROM pdv_customer WHERE email IS NOT NULL`).map((r) => [r.cpf_hash, r.email]),
			);
			await tx`DELETE FROM pdv_customer`;
			const rows = [
				...envio.customers.map((c) => ({
					id: c.customerId,
					cpf_hash: c.cpfHash,
					first_name: c.firstName,
					email: c.email ?? localEmails.get(c.cpfHash) ?? null,
					phone_last4: c.phoneLast4,
					has_phone: c.hasPhone,
				})),
				...pendingSignups.filter((s) => !incomingHashes.has(s.cpf_hash)),
			];
			if (rows.length) await tx`INSERT INTO pdv_customer ${tx(rows)}`;
		}
		if (envio.reservations !== undefined && envio.reservations.length) {
			await tx`
				UPDATE site_reservation s SET
					status = v.status, table_id = v."tableId", table_name = v."tableName",
					boardgame_id = v."boardgameId", boardgame_name = v."boardgameName",
					reason = v.reason, updated_at = now()
				FROM jsonb_to_recordset(${json(envio.reservations)}::jsonb)
					AS v("reservationId" uuid, status text, "tableId" text, "tableName" text, "boardgameId" text, "boardgameName" text, reason text)
				WHERE s.id = v."reservationId"`;
		}
		if (envio.completo) {
			const ids = envio.itens.map((i) => i.produtoId);
			await tx`UPDATE pdv_produto SET visivel = false WHERE visivel AND NOT (produto_id = ANY(${ids}))`;
		}
		for (const p of envio.pedidos) await atualizarPedido(tx, p);
		await tx`
			UPDATE pdv_sync SET pdv_seq = ${envio.pdvSeq}, eventos_aplicados_ate = ${envio.eventosAplicadosAte}, ultimo_contato_em = now(),
				ultimo_estoque_em = now(), ultimo_gerado_em = ${Number.isNaN(geradoEm.getTime()) ? null : geradoEm},
				versao_pdv = ${versaoPdv}
				${envio.completo ? tx`, ultima_foto_completa_em = now()` : tx``}
			WHERE id = 1`;
		return { aceito: true };
	});
	// Foto que saiu do produto sai do Blob (depois do commit; falha aqui não afeta o envio)
	if (fotosRemovidas.length) await apagarFotos(fotosRemovidas);
	return resultado;
}

/** Eventos depois do cursor do PDV, em ordem. Inclui os já confirmados: reaplicar não tem efeito no PDV. */
export async function listarEventos(depois: number, limite: number, versaoPdv: number | null = null) {
	const db = sql();
	const eventos = await db<{ id: string; tipo: string; pedido_id: string | null; membro_id: string | null; payload: Record<string, unknown>; criado_em: Date }[]>`
		SELECT id, tipo, pedido_id, membro_id, payload, criado_em FROM pdv_evento WHERE id > ${depois} ORDER BY id LIMIT ${limite}`;
	await db`UPDATE pdv_sync SET ultimo_contato_em = now(), versao_pdv = ${versaoPdv} WHERE id = 1`;
	return eventos.map((e) => ({
		id: Number(e.id),
		tipo: e.tipo,
		...(e.pedido_id ? { pedidoId: e.pedido_id } : {}),
		...(e.membro_id ? { assinaturaId: e.membro_id } : {}),
		criadoEm: e.criado_em.toISOString(),
		payload: e.payload,
	}));
}

/** Por que a loja recusou um pagamento do site, em texto para o cliente (códigos de aplicarPagamentoSite no PDV). */
const MOTIVO_RECUSA: Record<string, string> = {
	JA_PAGO: 'o pedido já estava pago',
	PEDIDO_ENCERRADO: 'o pedido já tinha sido encerrado',
	PAGAMENTO_EM_ANDAMENTO_NA_LOJA: 'a loja já estava recebendo este pedido no balcão',
	VALOR_DIVERGENTE: 'o valor não bateu com o pedido',
	PEDIDO_NAO_ENCONTRADO: 'a loja não achou o pedido',
};

/**
 * O PDV aplicou (ou recusou) os eventos: atualiza o status que o cliente vê e limpa dados de contato antigos.
 * Pagamento de pedido recusado pela loja (já pago, cancelado, valor errado) fica para devolver (ESTORNAR): quem
 * chama roda `estornarPendentes` depois, fora da transação. Devolve quantos ficaram para devolver.
 */
export async function confirmarEventos(resultados: ResultadoEvento[], versaoPdv: number | null = null) {
	return sql().begin(async (tx) => {
		let estornar = 0;
		for (const r of resultados) {
			const [antes] = await tx<{ aplicado_em: Date | null; tipo: string; pedido_id: string | null; payload: Record<string, unknown> }[]>`
				SELECT aplicado_em, tipo, pedido_id, payload FROM pdv_evento WHERE id = ${r.eventoId} FOR UPDATE`;
			if (!antes) continue;
			await tx`UPDATE pdv_evento SET aplicado_em = coalesce(aplicado_em, now()), resultado = ${tx.json(r as unknown as postgres.JSONValue)} WHERE id = ${r.eventoId}`;
			if (antes.tipo === 'RESERVA_CRIADA' && r.status === 'RECUSADO' && !antes.aplicado_em) {
				const reservationId = typeof antes.payload?.reservationId === 'string' ? antes.payload.reservationId : null;
				if (reservationId && UUID.test(reservationId)) {
					await tx`
						UPDATE site_reservation SET status = 'RECUSADA', reason = ${r.motivo}, updated_at = now()
						WHERE id = ${reservationId}::uuid AND status = 'PENDENTE'`;
				}
				continue;
			}
			if (antes.tipo === 'PAGAMENTO_APROVADO' && r.status === 'RECUSADO') {
				const marcados = await tx`
					UPDATE mp_pagamento SET status = 'ESTORNAR', motivo = ${`A loja recusou: ${r.motivo}`}, atualizado_em = now()
					WHERE evento_id = ${r.eventoId} AND status = 'APROVADO'`;
				estornar += marcados.count;
				if (marcados.count > 0 && antes.pedido_id) await releaseOrderCoupon(tx, antes.pedido_id);
				// O "pago" daqui foi otimista (gravado na aprovação): a situação do PDV vale, mesmo voltando para
				// "pagamento pendente" (ex.: a loja já recebia na comanda). Pagamento repetido: continua pago.
				if (r.pedido && r.pedido.status !== 'PAGO') {
					// checkout order refused by the store (e.g. sold out): it may already be RECUSADO from the
					// PEDIDO_CRIADO result in this same ack; keep that status and add the refund to the reason
					await tx`
						UPDATE pdv_pedido SET
							status = CASE WHEN status IN ('PAGAMENTO_PENDENTE', 'PAGO') THEN ${r.pedido.status} ELSE status END,
							numero_pdv = ${r.pedido.numeroPdv}, valido_ate = ${r.pedido.validoAte},
							motivo = ${`Pagamento devolvido: ${r.pedido.motivo ?? MOTIVO_RECUSA[r.motivo.split(':')[0]] ?? 'a loja não conseguiu fechar a venda'}`.slice(0, 300)},
							total_pix_centavos = ${r.pedido.totalPixCentavos ?? null}, atualizado_em = now()
						WHERE id = ${r.pedido.pedidoId} AND status IN ('PAGAMENTO_PENDENTE', 'PAGO', 'RECUSADO', 'CANCELADO', 'EXPIRADO')`;
				}
				continue;
			}
			if (r.pedido) await atualizarPedido(tx, r.pedido);
			// Recusa sem pedido (evento ilegível) só vale na primeira vez: um reenvio antigo não desfaz um pedido confirmado
			else if (r.status === 'RECUSADO' && !antes.aplicado_em) {
				await tx`
					UPDATE pdv_pedido SET status = 'RECUSADO', motivo = ${r.motivo}, atualizado_em = now()
					WHERE id = (SELECT pedido_id FROM pdv_evento WHERE id = ${r.eventoId}) AND status = 'AGUARDANDO_CONFIRMACAO'`;
			}
		}
		await tx`UPDATE pdv_sync SET ultimo_contato_em = now(), versao_pdv = ${versaoPdv} WHERE id = 1`;
		return { estornar };
	});
}

// ─── Faxina diária (Vercel Schedules `manutencao-pdv`) ────────────────

/**
 * Grava a expiração dos pedidos vencidos, mascara contatos antigos (LGPD) e limpa o limite por IP.
 * Antes rodava só quando o PC da loja mandava dados; agora roda todo dia, com ou sem a loja.
 * Devolve as fotos ainda usadas, para a faxina do Blob.
 */
export async function manutencao() {
	return sql().begin(async (tx) => {
		await expirarNaoConfirmados(tx);
		// LGPD: um dia depois de encerrado, o site guarda só primeiro nome e 4 dígitos
		const pedidos = await tx`
			UPDATE pdv_pedido SET nome_contato = split_part(nome_contato, ' ', 1), telefone_contato = right(telefone_contato, 4), email_contato = NULL, contato_mascarado = true
			WHERE NOT contato_mascarado AND status NOT IN ('AGUARDANDO_PAGAMENTO', 'AGUARDANDO_CONFIRMACAO', 'PAGAMENTO_PENDENTE')
				AND atualizado_em < now() - interval '1 day'`;
		// Evento: depois que a loja recebeu, ou quando o pedido dele já foi mascarado acima (expirou sem a
		// loja ver). Roda depois dos pedidos para pegar os mascarados nesta mesma passada.
		const eventos = await tx`
			UPDATE pdv_evento e SET payload = payload - 'nomeContato' - 'telefoneContato'
			WHERE payload ? 'telefoneContato'
				AND (aplicado_em < now() - interval '1 day'
					OR EXISTS (SELECT 1 FROM pdv_pedido p WHERE p.id = e.pedido_id AND p.contato_mascarado))`;
		// Mensalidade do site: CPF e contato só até o PC aplicar (o cadastro do membro continua na tabela membro)
		const assinaturas = await tx`
			UPDATE pdv_evento SET payload = payload - 'cliente'
			WHERE tipo = 'ASSINATURA_PAGA' AND payload ? 'cliente' AND aplicado_em < now() - interval '1 day'`;
		// Customer signup events: strip CPF and phone after the PDV applies them (LGPD)
		const signups = await tx`
			UPDATE pdv_evento SET payload = payload - 'cpf' - 'phone'
			WHERE tipo = 'CLIENTE_CADASTRADO' AND (payload ? 'cpf' OR payload ? 'phone') AND aplicado_em < now() - interval '1 day'`;
		const limites = await tx`DELETE FROM pdv_limite_ip WHERE janela < now() - interval '1 day'`;
		const fotos = await tx<{ url: string }[]>`SELECT DISTINCT jsonb_array_elements_text(fotos) AS url FROM pdv_produto WHERE fotos IS NOT NULL`;
		const boardgameFotos = await tx<{ url: string }[]>`SELECT DISTINCT image_url AS url FROM pdv_boardgame WHERE image_url IS NOT NULL AND image_url LIKE 'https://%'`;
		return {
			contatosMascarados: pedidos.count,
			eventosLimpos: eventos.count + assinaturas.count + signups.count,
			limitesApagados: limites.count,
			fotosEmUso: new Set([...fotos, ...boardgameFotos].map((f) => f.url)),
		};
	});
}
