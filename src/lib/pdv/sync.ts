/**
 * Contrato da sincronização com o site (regras puras, sem banco e sem dependências).
 *
 * O PC da loja nunca recebe conexão de fora: ele chama o site de tempos em tempos,
 * envia o estoque disponível e busca os pedidos feitos lá. Ver docs/API-SITE.md.
 *
 * FONTE ÚNICA: este arquivo é copiado byte a byte para o site (src/lib/pdv/sync.ts,
 * com `pnpm sync:contract`), e o CI do site falha se a cópia for diferente. Por isso
 * ele só importa `node:crypto`. Exemplos de mensagens em contract-fixtures/.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Prazo para o cliente pagar depois que a loja confirma o estoque. */
export const PRAZO_PAGAMENTO_HORAS = 48;
/** O site expira pedido não confirmado nesse prazo; o PDV não separa estoque para evento mais velho que isso. */
export const PRAZO_CONFIRMACAO_HORAS = 72;
/** Preço do site aceito se for o atual ou um do histórico desse período (a foto do site pode estar velha). */
export const PRECO_HISTORICO_DIAS = 7;
/** Requisição assinada vale por 5 minutos (evita reenvio de uma requisição capturada). */
export const ASSINATURA_VALIDADE_MS = 5 * 60_000;
/** Limite por item num pedido do site (o site também confere). */
export const MAX_QUANTIDADE_POR_ITEM = 10;
export const MAX_ITENS_POR_PEDIDO = 20;

/**
 * Contract version sent on every PDV request (`x-pdv-versao`) and echoed by the website (`x-site-versao`).
 * Bump whenever the protocol adds new capabilities required by either side.
 */
export const VERSAO_CONTRATO = 6;

/** SHA-256 hex digest of an 11-digit CPF for privacy-safe customer matching between PDV and website. */
export const hashCpf = (cpf: string): string =>
  createHash("sha256").update(cpf.replace(/\D/g, "")).digest("hex");

// ─── Tipos do protocolo ─────────────────────────────────

export interface ItemEventoPedido {
  produtoId: string;
  descricao: string;
  quantidade: number;
  precoUnitarioCentavos: number;
}

export interface EventoPedidoCriado {
  id: number;
  tipo: "PEDIDO_CRIADO";
  pedidoId: string;
  criadoEm: string;
  payload: {
    numero: number;
    itens: ItemEventoPedido[];
    nomeContato: string;
    telefoneContato: string;
    /** Desconto no Pix (centésimos de %) que o cliente viu ao fazer o pedido. Ausente = site antigo. */
    descontoPixBp?: number;
    couponBp?: number;
  };
}

/**
 * The customer paid the order on the site (Mercado Pago: Pix, credit or debit card, or Mercado Pago balance, which
 * arrives as DEBITO). The site checkout is pay-first: it sends PEDIDO_CRIADO and this event together, right after
 * the payment is confirmed at Mercado Pago. The PDV closes the sale; if the order cannot be paid any more (no stock,
 * cancelled, already paid, wrong amount), it refuses and the site refunds the customer.
 * Amount: PIX pays the Pix total (`descontoPixBp` of the order); the other methods pay the full (card) price.
 */
export interface EventoPagamentoPedido {
  id: number;
  tipo: "PAGAMENTO_APROVADO";
  pedidoId: string;
  criadoEm: string;
  payload: {
    pagamentoId: string;   // id do pagamento no Mercado Pago (idempotência)
    valorCentavos: number;
    metodo: MetodoOnline;
    pagoEm: string;
  };
}

/** Mensalidade de assinatura paga no site (cartão recorrente ou Pix mensal), já conferida no Mercado Pago. */
export interface EventoAssinaturaPaga {
  id: number;
  tipo: "ASSINATURA_PAGA";
  assinaturaId: string; // id da assinatura no site (uuid)
  criadoEm: string;
  payload: {
    nivel: number;
    valorCentavos: number;
    pagamentoId: string; // id do pagamento no Mercado Pago (cada mensalidade abre um ciclo, uma vez só)
    metodo: MetodoOnline;
    forma: "CARTAO" | "PIX";
    pagoEm: string;
    mpAssinatura: string | null; // id da assinatura recorrente no Mercado Pago (cartão)
    cliente: { nome: string; cpf: string; email: string; telefone: string };
    /**
     * Plan upgrade paid on the site (contract 5): the new cycle starts at `pagoEm`, ending the running one there,
     * instead of after the last paid cycle. Absent = the usual rule (append after the last cycle).
     */
    imediato?: true;
  };
}

/** O membro cancelou no site (ou no Mercado Pago): não renova mais. O ciclo pago vale até o fim. */
export interface EventoAssinaturaCancelada {
  id: number;
  tipo: "ASSINATURA_CANCELADA";
  assinaturaId: string;
  criadoEm: string;
  payload: { motivo: string | null };
}

/** Site-originated event adding and verifying an email on an existing PDV customer record. */
export interface CustomerEmailAddedEvent {
  id: number;
  tipo: "CLIENTE_EMAIL_ADICIONADO";
  criadoEm: string;
  payload: { customerId: string; email: string };
}

/** Site-originated full customer signup when the CPF did not exist in the PDV yet. */
export interface CustomerSignedUpEvent {
  id: number;
  tipo: "CLIENTE_CADASTRADO";
  criadoEm: string;
  payload: { name: string; cpf: string; email: string; phone: string };
}

/** Site-originated table and/or boardgame reservation request. */
export interface ReservationCreatedEvent {
  id: number;
  tipo: "RESERVA_CRIADA";
  criadoEm: string;
  payload: {
    reservationId: string;
    customerEmail: string;
    tableId: string | null;
    boardgameId: string | null;
    startsAt: string;
    endsAt: string;
    people: number;
    notes: string | null;
  };
}

/** Site-originated reservation cancellation by the customer. */
export interface ReservationCancelledEvent {
  id: number;
  tipo: "RESERVA_CANCELADA";
  criadoEm: string;
  payload: { reservationId: string; reason: string | null };
}

export type MetodoOnline = "PIX" | "CREDITO" | "DEBITO";
export type EventoSite =
  | EventoPedidoCriado
  | EventoPagamentoPedido
  | EventoAssinaturaPaga
  | EventoAssinaturaCancelada
  | CustomerEmailAddedEvent
  | CustomerSignedUpEvent
  | ReservationCreatedEvent
  | ReservationCancelledEvent;

export type ResultadoEvento =
  // pedido ausente = evento de assinatura (não mexe em pedido)
  | { eventoId: number; status: "APLICADO"; pedido?: StatusPedidoSite }
  // pedido ausente = evento em formato inválido (nada foi criado no PDV)
  | { eventoId: number; status: "RECUSADO"; motivo: string; pedido?: StatusPedidoSite; detalhes?: { produtoId: string; disponivel: number }[] };

/** Situação de um pedido do site, enviada junto com o estoque e nas confirmações. */
export interface StatusPedidoSite {
  pedidoId: string;      // id do pedido no site (Pedido.chaveExterna)
  numeroPdv: number;
  status: StatusSite;
  validoAte: string | null;
  motivo?: string | null;
  /**
   * Quanto cobrar no Pix pelo site (preço do PDV com o desconto no Pix do pedido). Só vem com o pedido esperando
   * pagamento; ausente ou null = o site não oferece pagar online (PDV antigo ou pedido sem desconto gravado).
   */
  totalPixCentavos?: number | null;
}

export type StatusSite = "PAGAMENTO_PENDENTE" | "PAGO" | "ENTREGUE" | "RECUSADO" | "CANCELADO" | "EXPIRADO";
export const STATUS_SITE: readonly StatusSite[] = ["PAGAMENTO_PENDENTE", "PAGO", "ENTREGUE", "RECUSADO", "CANCELADO", "EXPIRADO"];

/** Status do pedido no PDV (enum StatusPedido do Prisma; repetido aqui para o contrato não depender do Prisma). */
export type StatusPedidoPdv = "ABERTO" | "CONFIRMADO" | "PRONTO" | "ENTREGUE" | "CANCELADO" | "EXPIRADO" | "RECUSADO";

/** Componente de um KIT, com o disponível de cada um. */
export interface ComponenteKit {
  produtoId: string;
  quantidade: number;
  disponivel: number;
}

export interface ItemFoto {
  produtoId: string;
  sku: string | null;
  nome: string;
  categoria: string | null; // categoria do PDV
  grupo: string | null;     // categoria "pai" (ou a própria, se não tiver pai): vira a seção da vitrine
  precoCentavos: number;
  disponivel: number;
  noCatalogo: boolean; // false = sai da vitrine (desmarcado, inativo, excluído ou fora do período de venda)
  atualizadoEm: string;
  /** Só em KIT: o site desconta os pedidos pendentes de cada componente, como o PDV faz. */
  componentes?: ComponenteKit[];
  /**
   * Promoção vigente no canal site (precoCentavos já é o preço promocional). null = sem promoção:
   * o site limpa o selo. Ausente (PDV antigo) = o site mantém o que tinha até a próxima foto.
   */
  promocao?: PromocaoFoto | null;
  /**
   * Conteúdo da vitrine, editado no PDV. Ausente (PDV antigo) = o site mantém o que tinha.
   * Vem sempre inteiro: cada campo vazio é null (ou lista vazia), nunca ausente.
   */
  conteudo?: ConteudoFoto;
}

/** O que o site mostra além de nome e preço: tudo vem do cadastro do PDV. */
export interface ConteudoFoto {
  nomeSite: string | null;    // nome de vitrine; null = usa `nome`
  descricao: string | null;
  slug: string | null;        // endereço da página do produto (/loja/<slug>)
  destaque: boolean;          // aparece primeiro na seção
  fotos: string[];            // URLs públicas (Vercel Blob), na ordem; a 1ª é a capa
  ordemGrupo: number | null;  // ordem da seção (Categoria.ordem do grupo)
  /** Só em carta avulsa: dados para os filtros do site. Ausente (PDV antigo) = null. */
  carta?: CartaFoto | null;
}

/** Carta avulsa: o que diferencia uma da outra na vitrine. Sem imagem das APIs de cartas (licença). */
export interface CartaFoto {
  jogo: string;            // MAGIC, POKEMON, YUGIOH, ONE_PIECE, LORCANA
  nomeCarta: string;
  colecao: string;         // código, ex.: "OP01"
  colecaoNome: string | null;
  numero: string | null;
  raridade: string | null;
  condicao: string;        // NM, SP, MP, HP, DMG
  idioma: string;          // PT, EN, JP...
  acabamento: string;      // normal, foil...
}

/** Selo de promoção de um produto no site: preço antigo riscado, nome e até quando vale. */
export interface PromocaoFoto {
  id: string;
  nome: string;                  // até NOME_PROMOCAO_SITE_MAX caracteres
  precoOriginalCentavos: number; // preço cadastrado, mostrado riscado (maior que precoCentavos)
  terminaEm: string;             // ISO 8601
}

export interface EnvioEstoque {
  /** Contador dos envios: o site só aceita um número maior que o último aceito (bloqueia reenvio e envio atrasado). */
  pdvSeq: number;
  completo: boolean;
  eventosAplicadosAte: number;
  /** Só informativo: o site não decide nada pelo relógio do PC. */
  geradoEm: string;
  itens: ItemFoto[];
  pedidos: StatusPedidoSite[];
  /** Regras da loja para o site. Ausente (PDV antigo) = o site mantém o que tinha. */
  loja?: LojaFoto;
  /**
   * Assinaturas feitas no site (id de lá) que a loja cancelou no PDV: o site para de cobrar e de lembrar.
   * Ausente = nada a avisar.
   */
  assinaturasCanceladas?: string[];
  /**
   * What each site-made subscription still has in its current cycle (the site shows it on "my subscription").
   * Always the full list of subscriptions with a running cycle: a subscription missing from it has no running cycle,
   * so the site clears what it showed. Absent (older PDV) = the site keeps what it had.
   */
  saldosAssinaturas?: SaldoAssinatura[];
  /** Boardgame catalog and live availability status from the PDV. Absent (older PDV) = keep website fallback. */
  boardgames?: BoardgameSnapshot[];
  /** Active physical tables available for reservation. Absent (older PDV) = keep what the website had. */
  tables?: TableSnapshot[];
  /** Privacy-safe PDV customer directory (hashed CPF + optional masked phone hint) for site login. */
  customers?: CustomerSnapshot[];
  /** Recent and upcoming customer reservations synchronized from the PDV. */
  reservations?: ReservationSnapshot[];
}

export type BoardgameStatusSite = "DISPONIVEL" | "EM_USO" | "RESERVADO" | "MANUTENCAO";
export const BOARDGAME_STATUSES: readonly BoardgameStatusSite[] = ["DISPONIVEL", "EM_USO", "RESERVADO", "MANUTENCAO"];

export type BoardgameCategorySite = "leves" | "medios" | "grandes";
export const BOARDGAME_CATEGORIES: readonly BoardgameCategorySite[] = ["leves", "medios", "grandes"];

export type ReservationStatusSite = "PENDENTE" | "CONFIRMADA" | "EM_USO" | "CONCLUIDA" | "CANCELADA" | "RECUSADA";
export const RESERVATION_STATUSES: readonly ReservationStatusSite[] = ["PENDENTE", "CONFIRMADA", "EM_USO", "CONCLUIDA", "CANCELADA", "RECUSADA"];

export interface BoardgameSnapshot {
  id: string;
  slug: string;
  name: string;
  category: BoardgameCategorySite;
  players: string;
  tag: string;
  publisher: string;
  imageUrl: string | null;
  status: BoardgameStatusSite;
  visibleOnSite: boolean;
  sortOrder: number;
}

export interface TableSnapshot {
  id: string;
  name: string;
  capacity: number;
  active: boolean;
}

export interface CustomerSnapshot {
  customerId: string;
  cpfHash: string;
  firstName: string;
  email: string | null;
  phoneLast4: string | null;
  hasPhone: boolean;
}

export interface ReservationSnapshot {
  reservationId: string;
  customerEmail: string;
  tableId: string | null;
  tableName: string | null;
  boardgameId: string | null;
  boardgameName: string | null;
  status: ReservationStatusSite;
  startsAt: string;
  endsAt: string;
  people: number;
  reason: string | null;
}

/** Remaining allowance of one subscription (site id) in its running cycle. */
export interface SaldoAssinatura {
  assinaturaId: string;
  cicloInicio: string;
  cicloFim: string;
  inscricoesTotal: number;
  inscricoesRestantes: number;
  consumacaoTotalCentavos: number;
  consumacaoRestanteCentavos: number;
}

/**
 * Resposta do site ao envio do estoque. Recusado com `pdvSeq` = o contador do PDV ficou para trás (PC restaurado
 * de backup): o PDV pula para esse número e manda a foto completa no ciclo seguinte. Site antigo não manda `pdvSeq`.
 */
export interface RespostaEstoque {
  aceito: boolean;
  pdvSeq?: number;
}

export interface LojaFoto {
  /** Regra antiga (o preço era o do Pix). O PDV manda 0; o site de antes exige o campo. */
  acrescimoCartaoBp: number;
  /** O preço do PDV é o do cartão; desconto para pagar no Pix, em centésimos de % (500 = 5%). Ausente = PDV antigo. */
  descontoPixBp?: number;
  /** Planos de assinatura à venda (ativos). Ausente = PDV antigo (o site mantém o que tinha); lista vazia = nenhum. */
  planos?: PlanoFoto[];
  /** Active website coupons. Omitted by older PDVs; an empty list disables all codes. */
  coupons?: SiteCouponConfig[];
}

export interface SiteCouponConfig {
  code: string;
  discountBp: number;
}

/** Apply an order-level coupon after any payment-method discount. */
export function couponTotal(cents: number, discountBp: number) {
  return Math.max(1, cents - Math.round(cents * discountBp / 10_000));
}

export function normalizeCouponCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const code = input.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code) ? code : null;
}

function readSiteCoupons(value: unknown): SiteCouponConfig[] | null {
  if (!Array.isArray(value)) return null;
  const coupons: SiteCouponConfig[] = [];
  const seen = new Set<string>();
  for (const row of value) {
    if (!row || typeof row !== "object") return null;
    const code = normalizeCouponCode(row.code);
    const discountBp = inteiro(row.discountBp, 1, 9999);
    if (!code || discountBp === null || seen.has(code)) return null;
    seen.add(code);
    coupons.push({ code, discountBp });
  }
  return coupons;
}

/** Membership plan as displayed and billed on the website. */
export interface PlanoFoto {
  nivel: number;
  nome: string;
  precoCentavos: number;
  inscricoes: number;            // weekly tournament entries per month
  consumacaoCentavos: number;    // store credit per month
  descontoBp: number;            // store discount (500 = 5%)
  weeklyBoardgameHours?: number; // included boardgame hours per week
  boardgameGuests?: number;      // additional guests included for boardgame sessions
}

/** Foto de produto enviada pelo PDV (POST /api/pdv-sync/foto). O site guarda e devolve a URL pública. */
export interface EnvioFoto {
  produtoId: string;
  fotoId: string;
  tipo: "image/webp" | "image/jpeg" | "image/png";
  dados: string; // base64
}

/** Preço no Pix de um preço do PDV (que é o do cartão). O site usa a mesma conta, unidade por unidade. */
export const precoPix = (centavos: number, descontoPixBp: number) =>
  descontoPixBp > 0 ? Math.round(centavos * (1 - descontoPixBp / 10_000)) : centavos;

/** Total no Pix de um pedido: a mesma conta do site, unidade por unidade. */
export const totalPix = (itens: { precoUnitarioCentavos: number; quantidade: number }[], descontoPixBp: number) =>
  itens.reduce((s, i) => s + precoPix(i.precoUnitarioCentavos, descontoPixBp) * i.quantidade, 0);

/** Limites de conteúdo (o PDV também confere ao salvar). */
export const MAX_FOTOS_PRODUTO = 5;
export const MAX_FOTO_BYTES = 2_500_000; // depois de virar base64 cabe no corpo de 4,5 MB da Vercel
export const MAX_DESCRICAO_SITE = 1_000;
export const MAX_NOME_SITE = 80;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// ─── Assinatura ─────────────────────────────────────────

const base = (ts: string, metodo: string, caminho: string, corpo: string) => `${ts}\n${metodo.toUpperCase()}\n${caminho}\n${corpo}`;

export function assinar(segredo: string, ts: string, metodo: string, caminho: string, corpo: string): string {
  return createHmac("sha256", segredo).update(base(ts, metodo, caminho, corpo)).digest("base64url");
}

export function assinaturaValida(segredo: string, ts: string, metodo: string, caminho: string, corpo: string, assinatura: string, agora = Date.now()): boolean {
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(agora - t) > ASSINATURA_VALIDADE_MS) return false;
  const esperada = Buffer.from(assinar(segredo, ts, metodo, caminho, corpo));
  const recebida = Buffer.from(assinatura);
  return esperada.length === recebida.length && timingSafeEqual(esperada, recebida);
}

// ─── Eventos ────────────────────────────────────────────

const texto = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inteiro = (v: unknown, min: number, max: number) => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : null);

const data = (v: unknown) => { const t = texto(v, 40); return t && !Number.isNaN(Date.parse(t)) ? t : null; };
const metodoOnline = (v: unknown): MetodoOnline | null => (v === "PIX" || v === "CREDITO" || v === "DEBITO" ? v : null);
const idPagamento = (v: unknown) => { const t = texto(v, 64); return t && /^[A-Za-z0-9_-]+$/.test(t) ? t : null; };

const emailTexto = (v: unknown) => {
  const t = texto(v, 120)?.toLowerCase() ?? null;
  return t && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t) ? t : null;
};

/** Confere um evento vindo do site. Devolve null se o formato for inválido (o evento é recusado, não trava a fila). */
export function lerEvento(bruto: unknown): EventoSite | null {
  if (!bruto || typeof bruto !== "object") return null;
  const e = bruto as Record<string, unknown>;
  const id = inteiro(e.id, 1, Number.MAX_SAFE_INTEGER);
  const criadoEm = data(e.criadoEm);
  if (!id || !criadoEm) return null;
  if (e.tipo === "PAGAMENTO_APROVADO") return lerPagamentoPedido(id, criadoEm, e);
  if (e.tipo === "ASSINATURA_PAGA" || e.tipo === "ASSINATURA_CANCELADA") return lerEventoAssinatura(id, criadoEm, e);
  if (e.tipo === "CLIENTE_EMAIL_ADICIONADO" || e.tipo === "CLIENTE_CADASTRADO") return readCustomerEvent(id, criadoEm, e);
  if (e.tipo === "RESERVA_CRIADA" || e.tipo === "RESERVA_CANCELADA") return readReservationEvent(id, criadoEm, e);
  const pedidoId = texto(e.pedidoId, 64);
  if (!pedidoId || !UUID.test(pedidoId) || e.tipo !== "PEDIDO_CRIADO") return null;
  const p = e.payload as Record<string, unknown> | undefined;
  if (!p || !Array.isArray(p.itens) || p.itens.length === 0 || p.itens.length > MAX_ITENS_POR_PEDIDO) return null;
  const numero = inteiro(p.numero, 1, Number.MAX_SAFE_INTEGER);
  const nomeContato = texto(p.nomeContato, 80);
  const telefoneContato = texto(p.telefoneContato, 20);
  if (!numero || !nomeContato || !telefoneContato) return null;
  const descontoPixBp = p.descontoPixBp === undefined ? undefined : inteiro(p.descontoPixBp, 0, 5_000);
  const couponBp = p.couponBp === undefined ? undefined : inteiro(p.couponBp, 1, 9999);
  if (descontoPixBp === null || couponBp === null) return null;
  const itens: ItemEventoPedido[] = [];
  for (const bi of p.itens as Record<string, unknown>[]) {
    const produtoId = texto(bi?.produtoId, 64);
    const descricao = texto(bi?.descricao, 200);
    const quantidade = inteiro(bi?.quantidade, 1, MAX_QUANTIDADE_POR_ITEM);
    const preco = inteiro(bi?.precoUnitarioCentavos, 0, 100_000_000);
    if (!produtoId || !descricao || !quantidade || preco === null) return null;
    itens.push({ produtoId, descricao, quantidade, precoUnitarioCentavos: preco });
  }
  return {
    id, tipo: "PEDIDO_CRIADO", pedidoId, criadoEm,
    payload: { numero, itens: juntarItens(itens), nomeContato, telefoneContato, ...(descontoPixBp !== undefined ? { descontoPixBp } : {}), ...(couponBp !== undefined ? { couponBp } : {}) },
  };
}

function lerPagamentoPedido(id: number, criadoEm: string, e: Record<string, unknown>): EventoPagamentoPedido | null {
  const pedidoId = texto(e.pedidoId, 64);
  const p = e.payload as Record<string, unknown> | undefined;
  if (!pedidoId || !UUID.test(pedidoId) || !p) return null;
  const pagamentoId = idPagamento(p.pagamentoId), valorCentavos = inteiro(p.valorCentavos, 1, 100_000_000), metodo = metodoOnline(p.metodo), pagoEm = data(p.pagoEm);
  if (!pagamentoId || !valorCentavos || !metodo || !pagoEm) return null;
  return { id, tipo: "PAGAMENTO_APROVADO", pedidoId, criadoEm, payload: { pagamentoId, valorCentavos, metodo, pagoEm } };
}

function lerEventoAssinatura(id: number, criadoEm: string, e: Record<string, unknown>): EventoAssinaturaPaga | EventoAssinaturaCancelada | null {
  const assinaturaId = texto(e.assinaturaId, 64);
  const p = e.payload as Record<string, unknown> | undefined;
  if (!assinaturaId || !UUID.test(assinaturaId) || !p || typeof p !== "object") return null;
  if (e.tipo === "ASSINATURA_CANCELADA") {
    const motivo = p.motivo === null || p.motivo === undefined ? null : texto(p.motivo, 300);
    if (motivo === null && p.motivo != null) return null;
    return { id, tipo: "ASSINATURA_CANCELADA", assinaturaId, criadoEm, payload: { motivo } };
  }
  const nivel = inteiro(p.nivel, 1, 99), valorCentavos = inteiro(p.valorCentavos, 1, 100_000_000);
  const pagamentoId = idPagamento(p.pagamentoId), metodo = metodoOnline(p.metodo), pagoEm = data(p.pagoEm);
  const forma = p.forma === "CARTAO" || p.forma === "PIX" ? p.forma : null;
  const mpAssinatura = p.mpAssinatura === null || p.mpAssinatura === undefined ? null : idPagamento(p.mpAssinatura);
  const c = p.cliente as Record<string, unknown> | undefined;
  const nome = texto(c?.nome, 80), cpf = texto(c?.cpf, 11), email = texto(c?.email, 120), telefone = texto(c?.telefone, 20);
  if (!nivel || !valorCentavos || !pagamentoId || !metodo || !pagoEm || !forma || (p.mpAssinatura != null && !mpAssinatura)) return null;
  if (!nome || !cpf || !/^\d{11}$/.test(cpf) || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !telefone || !/^\d{10,13}$/.test(telefone)) return null;
  return {
    id, tipo: "ASSINATURA_PAGA", assinaturaId, criadoEm,
    payload: {
      nivel, valorCentavos, pagamentoId, metodo, forma, pagoEm, mpAssinatura, cliente: { nome, cpf, email: email.toLowerCase(), telefone },
      ...(p.imediato === true ? { imediato: true as const } : {}),
    },
  };
}

function readCustomerEvent(
  id: number, criadoEm: string, e: Record<string, unknown>,
): CustomerEmailAddedEvent | CustomerSignedUpEvent | null {
  const p = e.payload as Record<string, unknown> | undefined;
  if (!p || typeof p !== "object") return null;
  if (e.tipo === "CLIENTE_EMAIL_ADICIONADO") {
    const customerId = texto(p.customerId, 64);
    const email = emailTexto(p.email);
    if (!customerId || !email) return null;
    return { id, tipo: "CLIENTE_EMAIL_ADICIONADO", criadoEm, payload: { customerId, email } };
  }
  const name = texto(p.name, 80);
  const cpf = texto(p.cpf, 11);
  const email = emailTexto(p.email);
  const phone = texto(p.phone, 20);
  if (!name || !cpf || !/^\d{11}$/.test(cpf) || !email || !phone || !/^\d{10,13}$/.test(phone)) return null;
  return { id, tipo: "CLIENTE_CADASTRADO", criadoEm, payload: { name, cpf, email, phone } };
}

function readReservationEvent(
  id: number, criadoEm: string, e: Record<string, unknown>,
): ReservationCreatedEvent | ReservationCancelledEvent | null {
  const p = e.payload as Record<string, unknown> | undefined;
  if (!p || typeof p !== "object") return null;
  const reservationId = texto(p.reservationId, 64);
  if (!reservationId || !UUID.test(reservationId)) return null;
  if (e.tipo === "RESERVA_CANCELADA") {
    const reason = p.reason === null || p.reason === undefined ? null : texto(p.reason, 300);
    if (reason === null && p.reason != null) return null;
    return { id, tipo: "RESERVA_CANCELADA", criadoEm, payload: { reservationId, reason } };
  }
  const customerEmail = emailTexto(p.customerEmail);
  const tableId = p.tableId === null || p.tableId === undefined ? null : texto(p.tableId, 64);
  const boardgameId = p.boardgameId === null || p.boardgameId === undefined ? null : texto(p.boardgameId, 64);
  const startsAt = data(p.startsAt);
  const endsAt = data(p.endsAt);
  const people = inteiro(p.people, 1, 20);
  const notes = p.notes === null || p.notes === undefined ? null : texto(p.notes, 200);
  if (!customerEmail || (p.tableId != null && !tableId) || (p.boardgameId != null && !boardgameId)) return null;
  if (!startsAt || !endsAt || Date.parse(endsAt) <= Date.parse(startsAt) || !people || (p.notes != null && !notes)) return null;
  return {
    id, tipo: "RESERVA_CRIADA", criadoEm,
    payload: { reservationId, customerEmail, tableId, boardgameId, startsAt, endsAt, people, notes },
  };
}

/** Itens repetidos do mesmo produto viram uma linha só (com o preço da primeira). */
export function juntarItens(itens: ItemEventoPedido[]): ItemEventoPedido[] {
  const m = new Map<string, ItemEventoPedido>();
  for (const i of itens) {
    const j = m.get(i.produtoId);
    if (j) j.quantidade += i.quantidade;
    else m.set(i.produtoId, { ...i });
  }
  return [...m.values()];
}

// ─── Promoção ───────────────────────────────────────────

/** O selo do site é pequeno. */
export const NOME_PROMOCAO_SITE_MAX = 30;

/**
 * Confere o campo `promocao` de um produto do envio de estoque. Devolve a promoção válida ou null
 * (sem promoção, ou formato inválido: o produto aparece só com precoCentavos, sem selo).
 * Regras: nome com 1 a 30 caracteres, precoOriginalCentavos inteiro maior que precoCentavos, terminaEm data válida.
 */
export function lerPromocaoFoto(bruto: unknown, precoCentavos: number): PromocaoFoto | null {
  if (!bruto || typeof bruto !== "object") return null;
  const p = bruto as Record<string, unknown>;
  const id = texto(p.id, 64);
  const nome = texto(p.nome, NOME_PROMOCAO_SITE_MAX);
  const original = inteiro(p.precoOriginalCentavos, 1, 100_000_000);
  const terminaEm = texto(p.terminaEm, 40);
  if (!id || !nome || original === null || !Number.isInteger(precoCentavos) || original <= precoCentavos) return null;
  if (!terminaEm || Number.isNaN(Date.parse(terminaEm))) return null;
  return { id, nome, precoOriginalCentavos: original, terminaEm };
}

// ─── Validação do que o PDV manda (usada pelo site) ─────

const textoOpcional = (v: unknown, max: number) => (v === null || v === undefined ? null : typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
const textoExato = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const inteiroMin = (v: unknown, min = 0): v is number => Number.isInteger(v) && (v as number) >= min;

/** Confere a situação de um pedido enviada pelo PDV. null = formato inválido. */
export function lerStatusPedido(v: unknown): StatusPedidoSite | null {
  const p = v as Record<string, unknown> | null;
  if (!p || typeof p.pedidoId !== "string" || !/^[0-9a-f-]{36}$/i.test(p.pedidoId) || !inteiroMin(p.numeroPdv, 1) || !STATUS_SITE.includes(p.status as StatusSite)) return null;
  const validoAte = textoOpcional(p.validoAte, 40);
  const motivo = textoOpcional(p.motivo, 300);
  if (validoAte === undefined || motivo === undefined) return null;
  const totalPixCentavos = p.totalPixCentavos === undefined || p.totalPixCentavos === null ? p.totalPixCentavos : inteiro(p.totalPixCentavos, 1, 100_000_000);
  if (totalPixCentavos === null && p.totalPixCentavos !== null) return null;
  return {
    pedidoId: p.pedidoId, numeroPdv: p.numeroPdv, status: p.status as StatusSite, validoAte, motivo,
    ...(totalPixCentavos !== undefined ? { totalPixCentavos } : {}),
  };
}

/** Confere um envio de estoque (POST /api/pdv-sync/estoque). null = recusa o envio inteiro. */
export function lerEnvioEstoque(v: unknown): EnvioEstoque | null {
  const e = v as Record<string, unknown> | null;
  if (!e || !inteiroMin(e.pdvSeq, 1) || typeof e.completo !== "boolean" || !inteiroMin(e.eventosAplicadosAte) || !textoExato(e.geradoEm, 40)) return null;
  if (!Array.isArray(e.itens) || e.itens.length > 20_000 || !Array.isArray(e.pedidos) || e.pedidos.length > 1_000) return null;
  const itens: ItemFoto[] = [];
  for (const raw of e.itens as Record<string, unknown>[]) {
    const sku = textoOpcional(raw?.sku, 80);
    const categoria = textoOpcional(raw?.categoria, 120);
    const grupo = textoOpcional(raw?.grupo, 120);
    if (
      !textoExato(raw?.produtoId, 64) || !textoExato(raw.nome, 200) || !inteiroMin(raw.precoCentavos) || !inteiroMin(raw.disponivel) ||
      typeof raw.noCatalogo !== "boolean" || !textoExato(raw.atualizadoEm, 40) ||
      sku === undefined || categoria === undefined || grupo === undefined
    ) return null;
    let componentes: ComponenteKit[] | undefined;
    if (raw.componentes !== undefined) {
      if (!Array.isArray(raw.componentes) || raw.componentes.length > 50) return null;
      componentes = [];
      for (const c of raw.componentes as Record<string, unknown>[]) {
        if (!textoExato(c?.produtoId, 64) || !inteiroMin(c.quantidade, 1) || !inteiroMin(c.disponivel)) return null;
        componentes.push({ produtoId: c.produtoId, quantidade: c.quantidade, disponivel: c.disponivel });
      }
    }
    itens.push({
      produtoId: raw.produtoId, sku, nome: raw.nome, categoria, grupo, precoCentavos: raw.precoCentavos,
      disponivel: raw.disponivel, noCatalogo: raw.noCatalogo, atualizadoEm: raw.atualizadoEm,
      ...(componentes ? { componentes } : {}),
      // Ausente fica ausente (o site mantém o selo salvo); presente e inválida vira null (sem selo)
      ...(raw.promocao !== undefined ? { promocao: lerPromocaoFoto(raw.promocao, raw.precoCentavos) } : {}),
      // Ausente fica ausente; presente e inválido também fica ausente (o site mantém o conteúdo salvo)
      ...(raw.conteudo !== undefined && lerConteudoFoto(raw.conteudo) ? { conteudo: lerConteudoFoto(raw.conteudo)! } : {}),
    });
  }
  const pedidos: StatusPedidoSite[] = [];
  for (const raw of e.pedidos) {
    const p = lerStatusPedido(raw);
    if (!p) return null;
    pedidos.push(p);
  }
  let loja: LojaFoto | undefined;
  if (e.loja !== undefined) {
    const l = e.loja as Record<string, unknown> | null;
    const acrescimo = inteiro(l?.acrescimoCartaoBp, 0, 5_000);
    const desconto = l?.descontoPixBp === undefined ? undefined : inteiro(l.descontoPixBp, 0, 5_000);
    if (acrescimo === null || desconto === null) return null;
    const planos = l?.planos === undefined ? undefined : lerPlanos(l.planos);
    const coupons = l?.coupons === undefined ? undefined : readSiteCoupons(l.coupons);
    if (planos === null || coupons === null) return null;
    loja = { acrescimoCartaoBp: acrescimo, ...(desconto !== undefined ? { descontoPixBp: desconto } : {}), ...(planos ? { planos } : {}), ...(coupons ? { coupons } : {}) };
  }
  let assinaturasCanceladas: string[] | undefined;
  if (e.assinaturasCanceladas !== undefined) {
    if (!Array.isArray(e.assinaturasCanceladas) || e.assinaturasCanceladas.length > 1_000) return null;
    if (!e.assinaturasCanceladas.every((id) => typeof id === "string" && UUID.test(id))) return null;
    assinaturasCanceladas = e.assinaturasCanceladas as string[];
  }
  let saldosAssinaturas: SaldoAssinatura[] | undefined;
  if (e.saldosAssinaturas !== undefined) {
    if (!Array.isArray(e.saldosAssinaturas) || e.saldosAssinaturas.length > 5_000) return null;
    saldosAssinaturas = [];
    for (const raw of e.saldosAssinaturas as Record<string, unknown>[]) {
      const inicio = typeof raw?.cicloInicio === "string" ? Date.parse(raw.cicloInicio) : NaN;
      const fim = typeof raw?.cicloFim === "string" ? Date.parse(raw.cicloFim) : NaN;
      const total = inteiro(raw?.inscricoesTotal, 0, 1_000), restantes = inteiro(raw?.inscricoesRestantes, 0, 1_000);
      const consumacaoTotal = inteiro(raw?.consumacaoTotalCentavos, 0, 100_000_000), consumacaoRestante = inteiro(raw?.consumacaoRestanteCentavos, 0, 100_000_000);
      if (typeof raw?.assinaturaId !== "string" || !UUID.test(raw.assinaturaId) || Number.isNaN(inicio) || Number.isNaN(fim)) return null;
      if (total === null || restantes === null || consumacaoTotal === null || consumacaoRestante === null) return null;
      saldosAssinaturas.push({
        assinaturaId: raw.assinaturaId, cicloInicio: new Date(inicio).toISOString(), cicloFim: new Date(fim).toISOString(),
        inscricoesTotal: total, inscricoesRestantes: restantes, consumacaoTotalCentavos: consumacaoTotal, consumacaoRestanteCentavos: consumacaoRestante,
      });
    }
  }
  const boardgames = e.boardgames === undefined ? undefined : parseBoardgamesSnapshot(e.boardgames);
  const tables = e.tables === undefined ? undefined : parseTablesSnapshot(e.tables);
  const customers = e.customers === undefined ? undefined : parseCustomersSnapshot(e.customers);
  const reservations = e.reservations === undefined ? undefined : parseReservationsSnapshot(e.reservations);
  if (boardgames === null || tables === null || customers === null || reservations === null) return null;
  return {
    pdvSeq: e.pdvSeq, completo: e.completo, eventosAplicadosAte: e.eventosAplicadosAte, geradoEm: e.geradoEm, itens, pedidos,
    ...(loja ? { loja } : {}), ...(assinaturasCanceladas ? { assinaturasCanceladas } : {}),
    ...(saldosAssinaturas ? { saldosAssinaturas } : {}),
    ...(boardgames ? { boardgames } : {}),
    ...(tables ? { tables } : {}),
    ...(customers ? { customers } : {}),
    ...(reservations ? { reservations } : {}),
  };
}

function parseBoardgamesSnapshot(v: unknown): BoardgameSnapshot[] | null {
  if (!Array.isArray(v) || v.length > 1_000) return null;
  const out: BoardgameSnapshot[] = [];
  for (const raw of v as Record<string, unknown>[]) {
    const id = texto(raw?.id, 64), slug = texto(raw?.slug, 120), name = texto(raw?.name, 120);
    const players = texto(raw?.players, 40), tag = texto(raw?.tag, 80), publisher = texto(raw?.publisher, 120);
    const sortOrder = inteiro(raw?.sortOrder, 0, 100_000);
    const img = raw?.imageUrl;
    const imageUrl = img === null
      ? null
      : typeof img === "string" && ((img.startsWith("https://") && img.length <= 500) || /^[a-z0-9._-]{1,120}$/i.test(img))
        ? img
        : undefined;
    if (!id || !slug || !SLUG.test(slug) || !name || !players || !tag || !publisher || sortOrder === null || imageUrl === undefined) return null;
    if (!BOARDGAME_CATEGORIES.includes(raw?.category as BoardgameCategorySite)) return null;
    if (!BOARDGAME_STATUSES.includes(raw?.status as BoardgameStatusSite)) return null;
    if (typeof raw?.visibleOnSite !== "boolean") return null;
    out.push({
      id, slug, name, category: raw.category as BoardgameCategorySite, players, tag, publisher,
      imageUrl, status: raw.status as BoardgameStatusSite, visibleOnSite: raw.visibleOnSite, sortOrder,
    });
  }
  return out;
}

function parseTablesSnapshot(v: unknown): TableSnapshot[] | null {
  if (!Array.isArray(v) || v.length > 200) return null;
  const out: TableSnapshot[] = [];
  for (const raw of v as Record<string, unknown>[]) {
    const id = texto(raw?.id, 64), name = texto(raw?.name, 80), capacity = inteiro(raw?.capacity, 1, 100);
    if (!id || !name || !capacity || typeof raw?.active !== "boolean") return null;
    out.push({ id, name, capacity, active: raw.active });
  }
  return out;
}

function parseCustomersSnapshot(v: unknown): CustomerSnapshot[] | null {
  if (!Array.isArray(v) || v.length > 20_000) return null;
  const out: CustomerSnapshot[] = [];
  for (const raw of v as Record<string, unknown>[]) {
    const customerId = texto(raw?.customerId, 64), firstName = texto(raw?.firstName, 80);
    const cpfHash = typeof raw?.cpfHash === "string" && /^[0-9a-f]{64}$/.test(raw.cpfHash) ? raw.cpfHash : null;
    const email = raw?.email === null ? null : emailTexto(raw?.email);
    const phoneLast4 = raw?.phoneLast4 === null ? null : typeof raw?.phoneLast4 === "string" && /^\d{4}$/.test(raw.phoneLast4) ? raw.phoneLast4 : undefined;
    if (!customerId || !firstName || !cpfHash || (email === null && raw?.email !== null) || phoneLast4 === undefined || typeof raw?.hasPhone !== "boolean") return null;
    out.push({ customerId, cpfHash, firstName, email, phoneLast4, hasPhone: raw.hasPhone });
  }
  return out;
}

function parseReservationsSnapshot(v: unknown): ReservationSnapshot[] | null {
  if (!Array.isArray(v) || v.length > 2_000) return null;
  const out: ReservationSnapshot[] = [];
  for (const raw of v as Record<string, unknown>[]) {
    const reservationId = texto(raw?.reservationId, 64), customerEmail = emailTexto(raw?.customerEmail);
    const tableId = textoOpcional(raw?.tableId, 64), tableName = textoOpcional(raw?.tableName, 80);
    const boardgameId = textoOpcional(raw?.boardgameId, 64), boardgameName = textoOpcional(raw?.boardgameName, 120);
    const startsAt = data(raw?.startsAt), endsAt = data(raw?.endsAt);
    const people = inteiro(raw?.people, 1, 50), reason = textoOpcional(raw?.reason, 300);
    if (!reservationId || !UUID.test(reservationId) || !customerEmail || !RESERVATION_STATUSES.includes(raw?.status as ReservationStatusSite)) return null;
    if (tableId === undefined || tableName === undefined || boardgameId === undefined || boardgameName === undefined || !startsAt || !endsAt || !people || reason === undefined) return null;
    out.push({
      reservationId, customerEmail, tableId, tableName, boardgameId, boardgameName,
      status: raw.status as ReservationStatusSite, startsAt, endsAt, people, reason,
    });
  }
  return out;
}

/** Confere a lista de planos do envio. null = inválida. */
export function lerPlanos(v: unknown): PlanoFoto[] | null {
  if (!Array.isArray(v) || v.length > 10) return null;
  const out: PlanoFoto[] = [];
  for (const raw of v as Record<string, unknown>[]) {
    const nivel = inteiro(raw?.nivel, 1, 99), nome = texto(raw?.nome, 60), preco = inteiro(raw?.precoCentavos, 100, 10_000_000);
    const inscricoes = inteiro(raw?.inscricoes, 0, 100), consumacao = inteiro(raw?.consumacaoCentavos, 0, 10_000_000), desconto = inteiro(raw?.descontoBp, 0, 5_000);
    if (!nivel || !nome || !preco || inscricoes === null || consumacao === null || desconto === null) return null;
    const weeklyBoardgameHours = raw?.weeklyBoardgameHours === undefined ? undefined : inteiro(raw.weeklyBoardgameHours, 0, 168);
    const boardgameGuests = raw?.boardgameGuests === undefined ? undefined : inteiro(raw.boardgameGuests, 0, 20);
    if (weeklyBoardgameHours === null || boardgameGuests === null) return null;
    if (out.some((p) => p.nivel === nivel)) return null;
    const plan: PlanoFoto = { nivel, nome, precoCentavos: preco, inscricoes, consumacaoCentavos: consumacao, descontoBp: desconto };
    if (weeklyBoardgameHours !== undefined) plan.weeklyBoardgameHours = weeklyBoardgameHours;
    if (boardgameGuests !== undefined) plan.boardgameGuests = boardgameGuests;
    out.push(plan);
  }
  return out.sort((a, b) => a.nivel - b.nivel);
}

/** Confere as confirmações de eventos (POST /api/pdv-sync/eventos/ack). null = recusa o lote. */
export function lerResultados(v: unknown): ResultadoEvento[] | null {
  const r = (v as { resultados?: unknown } | null)?.resultados;
  if (!Array.isArray(r) || r.length > 500) return null;
  const out: ResultadoEvento[] = [];
  for (const raw of r as Record<string, unknown>[]) {
    if (!inteiroMin(raw?.eventoId, 1)) return null;
    const pedido = raw.pedido === undefined || raw.pedido === null ? undefined : lerStatusPedido(raw.pedido);
    if (pedido === null) return null;
    if (raw.status === "APLICADO") out.push({ eventoId: raw.eventoId, status: "APLICADO", ...(pedido ? { pedido } : {}) });
    else if (raw.status === "RECUSADO" && textoExato(raw.motivo, 300)) out.push({ eventoId: raw.eventoId, status: "RECUSADO", motivo: raw.motivo, pedido });
    else return null;
  }
  return out;
}

/** Confere o campo `conteudo`. Inválido vira null (o site mantém o que tinha, sem travar o envio). */
export function lerConteudoFoto(bruto: unknown): ConteudoFoto | null {
  if (!bruto || typeof bruto !== "object") return null;
  const c = bruto as Record<string, unknown>;
  const nomeSite = textoOpcional(c.nomeSite, MAX_NOME_SITE);
  const descricao = textoOpcional(c.descricao, MAX_DESCRICAO_SITE);
  const slug = textoOpcional(c.slug, 120);
  const ordemGrupo = c.ordemGrupo === null || c.ordemGrupo === undefined ? null : inteiro(c.ordemGrupo, 0, 1_000_000);
  if (nomeSite === undefined || descricao === undefined || slug === undefined || (slug !== null && !SLUG.test(slug))) return null;
  if (typeof c.destaque !== "boolean" || !Array.isArray(c.fotos) || c.fotos.length > MAX_FOTOS_PRODUTO) return null;
  const fotos: string[] = [];
  for (const f of c.fotos) {
    if (typeof f !== "string" || f.length > 500 || !f.startsWith("https://")) return null;
    fotos.push(f);
  }
  if (c.ordemGrupo !== null && c.ordemGrupo !== undefined && ordemGrupo === null) return null;
  const carta = c.carta === undefined || c.carta === null ? null : lerCartaFoto(c.carta);
  if (carta === undefined) return null;
  return { nomeSite, descricao, slug, destaque: c.destaque, fotos, ordemGrupo, ...(c.carta !== undefined ? { carta } : {}) };
}

/** undefined = inválida (recusa o conteúdo inteiro). */
function lerCartaFoto(bruto: unknown): CartaFoto | undefined {
  const c = bruto as Record<string, unknown> | null;
  if (!c || typeof c !== "object") return undefined;
  const curto = (v: unknown) => (textoExato(v, 40) ? v : undefined);
  const jogo = curto(c.jogo), colecao = curto(c.colecao), condicao = curto(c.condicao), idioma = curto(c.idioma), acabamento = curto(c.acabamento);
  const nomeCarta = textoExato(c.nomeCarta, 200) ? c.nomeCarta : undefined;
  const colecaoNome = textoOpcional(c.colecaoNome, 120), numero = textoOpcional(c.numero, 40), raridade = textoOpcional(c.raridade, 80);
  if (!jogo || !colecao || !condicao || !idioma || !acabamento || !nomeCarta || colecaoNome === undefined || numero === undefined || raridade === undefined) return undefined;
  return { jogo, nomeCarta, colecao, colecaoNome, numero, raridade, condicao, idioma, acabamento };
}

/** Confere o envio de uma foto. null = recusa. */
export function lerEnvioFoto(v: unknown): EnvioFoto | null {
  const f = v as Record<string, unknown> | null;
  if (!f || !textoExato(f.produtoId, 64) || !textoExato(f.fotoId, 64) || !/^[A-Za-z0-9_-]+$/.test(f.fotoId) || !/^[A-Za-z0-9_-]+$/.test(f.produtoId)) return null;
  if (f.tipo !== "image/webp" && f.tipo !== "image/jpeg" && f.tipo !== "image/png") return null;
  if (typeof f.dados !== "string" || f.dados.length === 0 || f.dados.length > Math.ceil(MAX_FOTO_BYTES / 3) * 4) return null;
  return { produtoId: f.produtoId, fotoId: f.fotoId, tipo: f.tipo, dados: f.dados };
}

// ─── Estoque e prazos ───────────────────────────────────

/** Disponível para venda: estoque menos o que já está separado para pedidos. */
export const livre = (p: { estoque: number; estoqueReservado: number }) => Math.max(0, p.estoque - p.estoqueReservado);

/** Kit: quantos kits completos dá para montar com os componentes livres. */
export function disponivelKit(componentes: { quantidade: number; componente: { estoque: number; estoqueReservado: number; controlaEstoque: boolean } }[]): number {
  if (componentes.length === 0) return 0;
  const n = Math.min(...componentes.map((c) => (c.componente.controlaEstoque ? Math.floor(livre(c.componente) / Math.max(1, c.quantidade)) : Infinity)));
  return Number.isFinite(n) ? n : SEM_CONTROLE;
}

/** Produto sem controle de estoque aparece no site com esta quantidade (o limite por item segura o pedido). */
export const SEM_CONTROLE = 99;

export const prazoPagamento = (confirmadoEm: Date) => new Date(confirmadoEm.getTime() + PRAZO_PAGAMENTO_HORAS * 3_600_000);

/** Status do PDV → o que o site mostra. ABERTO = estoque separado, esperando o pagamento. */
export function statusParaSite(status: StatusPedidoPdv): StatusSite {
  switch (status) {
    case "ABERTO": case "PRONTO": return "PAGAMENTO_PENDENTE";
    case "CONFIRMADO": return "PAGO";
    case "ENTREGUE": return "ENTREGUE";
    case "RECUSADO": return "RECUSADO";
    case "EXPIRADO": return "EXPIRADO";
    case "CANCELADO": return "CANCELADO";
  }
}

/** Evento mais velho que o prazo de confirmação: o site já expirou o pedido, o PDV não separa nada. */
export const eventoVencido = (criadoEm: string, agora = new Date()) =>
  agora.getTime() - Date.parse(criadoEm) > PRAZO_CONFIRMACAO_HORAS * 3_600_000;

/** O preço que veio do site é um preço que o produto teve de verdade (atual ou no histórico recente)? */
export function precoConfere(precoSite: number, precoAtual: number, historico: number[]): boolean {
  return precoSite === precoAtual || historico.includes(precoSite);
}

/** URL do site: https sempre, exceto localhost (testes). */
export function urlSiteValida(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}

/** Espera entre tentativas quando o site não responde: 15 s, 30 s, 1 min… até 5 min. */
export function esperaAposFalhas(falhas: number, baseMs = 15_000, maxMs = 5 * 60_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, falhas - 1));
}
