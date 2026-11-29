import type { APIRoute } from 'astro';
import { checkBotId } from 'botid/server';
import { handle, json, pedidosNoSite, readJson, type CriarPedidoInput } from '../../../../lib/pdv';
import { dentroDoLimite, hashIp } from '../../../../lib/pdv/limite';
import { site } from '../../../../lib/content';

export const prerender = false;

/**
 * POST /api/pdv/pedidos — cria um pedido para retirada na loja. Nasce aguardando a
 * confirmação do estoque pelo PC da loja; depois o pagamento é combinado no WhatsApp.
 * Corpo: `{ itens: [{ produtoId, quantidade }], nomeContato, telefoneContato }`.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* adaptador sem IP do cliente */
	}
	// Loja desligada no CMS (`shop.enabled`) também não aceita pedido por aqui
	if (!pedidosNoSite || !site.shop.enabled) {
		return json({ erro: { codigo: 'LOJA_OFFLINE', mensagem: 'Os pedidos estão indo pelo WhatsApp agora. Manda por lá que a gente separa.' } }, 503);
	}
	// Robô criando pedido com telefone aleatório seguraria o estoque da loja por horas
	if (await ehRobo(request)) {
		return json({ erro: { codigo: 'ACESSO_NEGADO', mensagem: 'Não deu pra confirmar o pedido por aqui. Manda pelo WhatsApp que a gente separa.' } }, 403);
	}
	const permitido = await dentroDoLimite(ip).catch(() => true); // limite fora do ar não bloqueia venda
	if (!permitido) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitos pedidos seguidos. Espera uns minutos ou chama a gente no WhatsApp.' } }, 429);
	}
	if (!request.headers.get('content-type')?.includes('application/json')) {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'Envie JSON.' } }, 415);
	}
	const body = (await readJson(request)) as Partial<CriarPedidoInput> | null;
	if (!body || typeof body !== 'object') {
		return json({ erro: { codigo: 'FORMATO_INVALIDO', mensagem: 'JSON inválido.' } }, 400);
	}
	return handle((pdv) =>
		pdv.criarPedido(
			{
				itens: Array.isArray(body.itens) ? body.itens : [],
				nomeContato: String(body.nomeContato ?? ''),
				telefoneContato: String(body.telefoneContato ?? ''),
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
