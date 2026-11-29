import type { APIRoute } from 'astro';
import { handle } from '../../../../../lib/pdv';
import { mercadoPagoConfigurado } from '../../../../../lib/mp/cliente';

export const prerender = false;

/** GET /api/pdv/pedidos/:id — status da reserva (e se dá para pagar no Pix pelo site). O id é um UUID difícil de adivinhar. */
export const GET: APIRoute = ({ params }) => handle((pdv) => pdv.buscarPedido(params.id ?? '', mercadoPagoConfigurado()));
