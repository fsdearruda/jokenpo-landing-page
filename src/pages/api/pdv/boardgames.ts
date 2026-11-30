import type { APIRoute } from 'astro';
import { sql } from '../../../lib/db';

export const prerender = false;

type BoardgameRow = {
	id: string;
	slug: string;
	name: string;
	category: 'leves' | 'medios' | 'grandes';
	players: string;
	tag: string;
	publisher: string;
	image_url: string | null;
	status: 'DISPONIVEL' | 'EM_USO' | 'RESERVADO' | 'MANUTENCAO';
};

/**
 * GET /api/pdv/boardgames: live store boardgame shelf and availability status synced from the PDV.
 * Returns `{ source: 'fallback', games: [] }` when the PDV has not synced yet or the database is unreachable.
 */
export const GET: APIRoute = async () => {
	try {
		const rows = await sql()<BoardgameRow[]>`
			SELECT id, slug, name, category, players, tag, publisher, image_url, status
			FROM pdv_boardgame
			WHERE visible_on_site
			ORDER BY sort_order ASC, name ASC`;
		if (!rows.length) {
			return Response.json(
				{ source: 'fallback', games: [] },
				{ headers: { 'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=300' } },
			);
		}
		return Response.json(
			{
				source: 'pdv',
				games: rows.map((r) => ({
					id: r.slug,
					name: r.name,
					category: r.category,
					players: r.players,
					tag: r.tag,
					publisher: r.publisher,
					image: r.image_url,
					status: r.status,
				})),
			},
			{ headers: { 'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=300' } },
		);
	} catch {
		return Response.json(
			{ source: 'fallback', games: [] },
			{ headers: { 'Cache-Control': 'public, max-age=0, s-maxage=15' } },
		);
	}
};
