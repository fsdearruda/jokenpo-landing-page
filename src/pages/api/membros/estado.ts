import type { APIRoute } from 'astro';
import { handle } from '../../../lib/pdv';
import { estadoDoPix, reconcilePendingMembershipCard } from '../../../lib/pagamentos';
import { membroDoCookie } from '../../../lib/sessao-http';

export const prerender = false;

/** POST /api/membros/estado: subscription status and the latest Pix (or pending first-month card check). */
export const POST: APIRoute = ({ cookies }) =>
	handle(async () => {
		let membro = await membroDoCookie(cookies);
		if (membro.initialCardPending) {
			await reconcilePendingMembershipCard(membro.id);
			membro = await membroDoCookie(cookies);
		}
		return { membro: { status: membro.status, pagoAte: membro.pagoAte }, pix: await estadoDoPix({ membroId: membro.id }) };
	});
