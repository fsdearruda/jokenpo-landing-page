import type { APIRoute } from 'astro';
import { handle } from '../../../../../lib/pdv';
import { carteiraDoPedido } from '../../../../../lib/pagamentos';

export const prerender = false;

/** POST /api/pdv/pedidos/:id/carteira — Checkout Pro preference for the Payment Brick's Mercado Pago option. */
export const POST: APIRoute = ({ params }) => handle(() => carteiraDoPedido(params.id ?? ''));
