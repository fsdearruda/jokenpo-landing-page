/**
 * Whether the online checkout is open: shop on in the CMS, orders on the site, Mercado Pago configured and the store
 * PC syncing recently with a contract that understands card payments (3+). Otherwise the bag goes by WhatsApp.
 */
import { site } from './content';
import { mercadoPagoConfigurado } from './mp/cliente';
import { pedidosNoSite } from './pdv';
import { contatoDaLoja } from './pdv/cloud';
import { lojaOffline } from './pdv/estoque';

export async function checkoutAberto(): Promise<boolean> {
	if (!site.shop.enabled || !pedidosNoSite || !mercadoPagoConfigurado()) return false;
	const { vistaEm, estoqueEm, versaoPdv } = await contatoDaLoja();
	return !lojaOffline({ vistaEm, estoqueEm }) && (versaoPdv ?? 0) >= 3;
}
