import { couponCustomer, couponError, trimCouponCode } from '../../../../lib/coupons';
import type { APIRoute } from 'astro';
import { checkBotId } from 'botid/server';
import { handle, json, pedidosNoSite, readJson, type CriarPedidoInput } from '../../../../lib/pdv';
import { dentroDoLimite, hashIp } from '../../../../lib/pdv/limite';
import { site } from '../../../../lib/content';
import { mercadoPagoConfigurado } from '../../../../lib/mp/cliente';
import { accountContact, checkCheckoutCpf, requestAccountAtCheckout, saveAccountContact, signedInSubscriber } from '../../../../lib/customer-account';
import { PdvError } from '../../../../lib/pdv/types';
import { sessaoDaRequisicao } from '../../../../lib/sessao-http';

export const prerender = false;

/**
 * POST /api/pdv/pedidos — checkout: creates a pickup order waiting for payment (the units are held while the customer
 * pays; the store PC gets it with the approved payment). Body: `{ itens: [{ produtoId, quantidade }], nomeContato,
 * telefoneContato, emailContato, criarConta?: { cpf } }`. Without Mercado Pago the shop takes orders by WhatsApp only.
 * `criarConta` (first-time buyer, not signed in): after the order exists, e-mails the account activation link and
 * answers `conta: 'LINK_ENVIADO' | 'CONTA_EXISTENTE' | 'FALHOU'` next to the order; the order never fails because of it.
 */
export const POST: APIRoute = async ({ request, clientAddress, cookies }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* adaptador sem IP do cliente */
	}
	// Loja desligada no CMS (`shop.enabled`) também não aceita pedido por aqui
	if (!pedidosNoSite || !site.shop.enabled || !mercadoPagoConfigurado()) {
		return json({ erro: { codigo: 'LOJA_OFFLINE', mensagem: 'O pagamento pelo site está pausado. Envie seu pedido pelo WhatsApp.' } }, 503);
	}
	// Robô criando pedido com telefone aleatório seguraria o estoque da loja por horas
	if (await ehRobo(request)) {
		return json({ erro: { codigo: 'ACESSO_NEGADO', mensagem: 'Falha na verificação de segurança. Recarregue a página e tente novamente.' } }, 403);
	}
	const permitido = await dentroDoLimite(ip).catch(() => true); // limite fora do ar não bloqueia venda
	if (!permitido) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitas tentativas seguidas. Aguarde alguns minutos.' } }, 429);
	}
	if (!request.headers.get('content-type')?.includes('application/json')) {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	}
	const body = (await readJson(request)) as (Partial<CriarPedidoInput> & { criarConta?: { cpf?: unknown }; coupon?: unknown }) | null;
	if (!body || typeof body !== 'object') {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'JSON inválido.' } }, 400);
	}
	// Signed in with a store account: the order goes under the account e-mail (that is how it is linked to the customer)
	let signedIn;
	try {
		signedIn = await signedInSubscriber(await sessaoDaRequisicao(cookies));
	} catch {
		return json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Não foi possível verificar sua sessão. Tente novamente.' } }, 503);
	}
	if (signedIn) body.emailContato = signedIn.email;
	// Account opt-in: a bad CPF is answered before the order holds any stock
	let accountCpf: string | null = null;
	if (!signedIn && body.criarConta && typeof body.criarConta === 'object') {
		try {
			accountCpf = checkCheckoutCpf(body.criarConta.cpf);
		} catch (error) {
			if (error instanceof PdvError) return json({ erro: { codigo: error.code, mensagem: error.message, detalhes: { campo: 'cpf' } } }, error.status);
			throw error;
		}
	}
	const contact = {
		nomeContato: String(body.nomeContato ?? '').trim(),
		telefoneContato: String(body.telefoneContato ?? '').trim(),
		emailContato: String(body.emailContato ?? ''),
	};
	// Signed in without typing the contact: the account's saved one (the phone never goes to the browser)
	if (signedIn && (!contact.nomeContato || !contact.telefoneContato)) {
		const saved = await accountContact(signedIn.email).catch(() => null);
		if (saved) {
			contact.nomeContato ||= saved.nome;
			contact.telefoneContato ||= saved.telefone;
		}
	}
	return handle(async (pdv) => {
		const code = trimCouponCode(body.coupon);
		if (code && !signedIn) throw couponError('Entre na sua conta para usar um cupom.');
		const coupon = code && signedIn ? { code, customer: await couponCustomer(signedIn.email) } : undefined;
		const order = await pdv.criarPedido(
			{ itens: Array.isArray(body.itens) ? body.itens : [], ...contact },
			{ ipHash: ip ? hashIp(ip) : undefined, accountRequested: accountCpf !== null, coupon },
		);
		// the contact used signed in is the account's from now on
		if (signedIn) await saveAccountContact(signedIn.email, { nome: contact.nomeContato, telefone: contact.telefoneContato }).catch(() => {});
		if (accountCpf === null) return order;
		const conta = await requestAccountAtCheckout({
			nome: contact.nomeContato,
			cpf: accountCpf,
			email: contact.emailContato,
			telefone: contact.telefoneContato,
		});
		return { ...order, conta };
	});
};

/** BotID da Vercel (a sacola da /loja registra esta rota). Fora da Vercel/em dev responde humano. */
async function ehRobo(request: Request) {
	try {
		const { isBot } = await checkBotId({ advancedOptions: { headers: Object.fromEntries(request.headers) } });
		return isBot;
	} catch (error) {
		// Falha do serviço não derruba a venda: o limite por IP e por telefone continua valendo
		console.error('[pdv] BotID indisponível', error instanceof Error ? error.message : error);
		return false;
	}
}
