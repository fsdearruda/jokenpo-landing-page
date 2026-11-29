import type { APIRoute } from 'astro';
import { handle, json, readJson } from '../../../../../lib/pdv';
import { estadoDoPix, pixDoPedido } from '../../../../../lib/pagamentos';
import { dentroDoLimite } from '../../../../../lib/pdv/limite';

export const prerender = false;

/**
 * POST /api/pdv/pedidos/:id/pix — gera o Pix do pedido (ou devolve o que já está aberto). Corpo: `{ email }`
 * (o Mercado Pago exige e manda o comprovante). Só depois que a loja separou o estoque.
 */
export const POST: APIRoute = async ({ params, request, clientAddress }) => {
	let ip: string | undefined;
	try {
		ip = clientAddress;
	} catch {
		/* sem IP */
	}
	if (!(await dentroDoLimite(ip).catch(() => true))) {
		return json({ erro: { codigo: 'MUITAS_TENTATIVAS', mensagem: 'Muitas tentativas seguidas. Espera uns minutos.' } }, 429);
	}
	const body = (await readJson(request)) as { email?: unknown } | null;
	return handle(() => pixDoPedido(params.id ?? '', String(body?.email ?? '')));
};

/** GET /api/pdv/pedidos/:id/pix — situação do Pix (a sacola consulta enquanto mostra o QR). */
export const GET: APIRoute = ({ params }) =>
	handle(async () => {
		const id = params.id ?? '';
		if (!/^[0-9a-f-]{36}$/i.test(id)) return { pix: null };
		return { pix: await estadoDoPix({ pedidoId: id }) };
	});
