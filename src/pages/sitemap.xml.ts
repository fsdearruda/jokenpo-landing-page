import type { APIRoute } from 'astro';
import { site } from '../lib/content';
import { getPdv } from '../lib/pdv';
import { SITE_URL } from '../lib/site-url';

// Gerado a cada pedido (com cache na CDN): inclui a página de cada produto que está na vitrine do PDV.
export const prerender = false;

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const GET: APIRoute = async () => {
	const siteUrl = SITE_URL;
	// Loja desligada no CMS: só a página inicial, sem consultar o banco
	const catalogo = site.shop.enabled ? await getPdv().listarCatalogo().catch(() => null) : null;
	const urls = [
		`${siteUrl}/`,
		...(site.shop.enabled ? [`${siteUrl}/loja`] : []),
		`${siteUrl}/membros`,
		...(catalogo ?? []).flatMap((p) => (p.slug ? [`${siteUrl}/loja/${p.slug}`] : [])),
	];
	const body = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
		...urls.map((loc) => `  <url><loc>${xml(loc)}</loc></url>`),
		'</urlset>',
		'',
	].join('\n');
	return new Response(body, {
		headers: {
			'Content-Type': 'application/xml; charset=utf-8',
			'Cache-Control': 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400',
		},
	});
};
