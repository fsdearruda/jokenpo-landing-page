import type { APIRoute } from 'astro';
import { checkBotId } from 'botid/server';
import { handle, json, pedidosNoSite, readJson, type CriarPedidoInput } from '../../../../lib/pdv';
import { dentroDoLimite, hashIp } from '../../../../lib/pdv/limite';
import { site } from '../../../../lib/content';
import { mercadoPagoConfigurado } from '../../../../lib/mp/cliente';
import { signedInSubscriber } from '../../../../lib/customer-account';
import { sessaoDaRequisicao } from '../../../../lib/sessao-http';

export const prerender = false;

/**
 * POST /api/pdv/pedidos — checkout: creates a pickup order waiting for payment (the units are held while the customer
 * pays; the store PC gets it with the approved payment). Body: `{ itens: [{ produtoId, quantidade }], nomeContato,
 * telefoneContato, emailContato }`. Without Mercado Pago the shop takes orders by WhatsApp only.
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
	const body = (await readJson(request)) as Partial<CriarPedidoInput> | null;
	if (!body || typeof body !== 'object') {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'JSON inválido.' } }, 400);
	}
	// Signed in with a store account: the order goes under the account e-mail (that is how it is linked to the customer)
	const signedIn = await (async () => signedInSubscriber(await sessaoDaRequisicao(cookies)))().catch(() => null);
	if (signedIn) body.emailContato = signedIn.email;
	return handle((pdv) =>
		pdv.criarPedido(
			{
				itens: Array.isArray(body.itens) ? body.itens : [],
				nomeContato: String(body.nomeContato ?? ''),
				telefoneContato: String(body.telefoneContato ?? ''),
				emailContato: String(body.emailContato ?? ''),
			},
			{ ipHash: ip ? hashIp(ip) : undefined },
		),
	);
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
