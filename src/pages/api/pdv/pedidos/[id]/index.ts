import type { APIRoute } from 'astro';
import { handle } from '../../../../../lib/pdv';
import { estadoDoPagamento } from '../../../../../lib/pagamentos';

export const prerender = false;

/**
 * GET /api/pdv/pedidos/:id — the order and its latest payment (the order page polls it while a Pix is open or a
 * card is in review). The id is a hard-to-guess UUID.
 */
export const GET: APIRoute = ({ params }) =>
	handle(async (pdv) => {
		const pedido = await pdv.buscarPedido(params.id ?? '');
		return { ...pedido, pagamento: await estadoDoPagamento(pedido.id) };
	});
