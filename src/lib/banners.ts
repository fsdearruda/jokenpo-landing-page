import type { ImageMetadata } from 'astro';
import { site as siteData } from './content';

export type BannerPlacement = 'loja' | 'inicio' | 'topo';
export type BannerTone = 'yellow' | 'cyan' | 'pink';

export interface BannerSlide {
	/** Repository path (`/src/assets/banners/...`) or public URL; omit for built-in Arcade editorial card. */
	src?: string;
	/** Optional mobile artwork (`/src/assets/banners/...`) rendered below 720px via `<picture>`. */
	mobileSrc?: string;
	alt: string;
	link?: string;
	eyebrow?: string;
	title?: string;
	description?: string;
	cta?: string;
	tone?: BannerTone;
}

export interface Banner {
	title: string;
	active: boolean;
	placement: BannerPlacement[];
	/** `AAAA-MM-DD`; vazio = desde já. */
	startDate?: string;
	/** `AAAA-MM-DD`, inclusivo; vazio = sem fim. */
	endDate?: string;
	link?: string;
	/** Texto do botão no bloco da página inicial. */
	cta?: string;
	/** Segundos entre as fotos do carrossel. */
	interval?: number;
	/** Na ordem em que giram; a ordem é a da lista no CMS. */
	slides: BannerSlide[];
}

const assets = import.meta.glob<{ default: ImageMetadata }>('/src/assets/banners/*.{jpg,jpeg,png,webp,avif}', {
	eager: true,
});

export const resolveBannerImage = (src: string): ImageMetadata | string => {
	const path = src.startsWith('/') ? src : `/${src}`;
	return assets[path]?.default ?? src;
};

export type BannerShape = 'wide' | 'square' | 'tall';

/** Frame shape from image dimensions: wide strip, square, or tall (stories/feed). */
export const bannerShape = (width: number, height: number): BannerShape => {
	const ratio = width / height;
	return ratio >= 1.4 ? 'wide' : ratio > 0.9 ? 'square' : 'tall';
};

/** Resolve effective target link for a slide (slide link overrides banner-level link). */
export const resolveSlideLink = (banner: Pick<Banner, 'link'>, slide: Pick<BannerSlide, 'link'>): string | undefined =>
	slide.link?.trim() || banner.link?.trim() || undefined;

/** Whether a slide has custom artwork rather than falling back to the built-in editorial card. */
export const hasSlideArtwork = (slide: Pick<BannerSlide, 'src'>): boolean => Boolean(slide.src?.trim());

/** Link para a /loja ou um produto dela (relativo ou com o domínio do site). */
const apontaParaLoja = (link?: string) => Boolean(link && /^(https?:\/\/[^/]+)?\/loja(\/|[?#]|$)/.test(link.trim()));

/** Keep only renderable slides and drop shop slides while the online store is disabled. */
export const filterBannerSlides = (banner: Pick<Banner, 'link' | 'slides'>, shopEnabled: boolean): BannerSlide[] =>
	banner.slides.filter((slide) => {
		if (!slide.src?.trim() && !slide.title?.trim()) return false;
		if (!shopEnabled && apontaParaLoja(resolveSlideLink(banner, slide))) return false;
		return true;
	});

/** Frame aspect ratios (desktop and optional mobile) and shape derived from the 1st slide. */
export const bannerFrame = (banner: Banner): { ratio: string; mobileRatio?: string; shape: BannerShape } => {
	const first = banner.slides[0];
	if (!first?.src?.trim()) return { ratio: '3 / 1', shape: 'wide' };
	const desktop = resolveBannerImage(first.src.trim());
	const base =
		typeof desktop === 'string'
			? { ratio: '4 / 5', shape: 'tall' as const }
			: { ratio: `${desktop.width} / ${desktop.height}`, shape: bannerShape(desktop.width, desktop.height) };
	if (!first.mobileSrc?.trim()) return base;
	const mobile = resolveBannerImage(first.mobileSrc.trim());
	const mobileRatio = typeof mobile === 'string' ? '1 / 1' : `${mobile.width} / ${mobile.height}`;
	return { ...base, mobileRatio };
};

const ddmm = (date: string) => date.slice(0, 10).split('-').reverse().slice(0, 2).join('/');

/** Período escrito para a página: `26/11 até 28/11`, `Até 28/11` ou `A partir de 26/11`. */
export const bannerPeriod = (banner: Banner) => {
	const { startDate: start, endDate: end } = banner;
	if (start && end) return start.slice(0, 10) === end.slice(0, 10) ? `Só em ${ddmm(end)}` : `${ddmm(start)} até ${ddmm(end)}`;
	if (end) return `Até ${ddmm(end)}`;
	if (start) return `A partir de ${ddmm(start)}`;
	return '';
};

/** Data de hoje em Natal (UTC−3), no formato do CMS. */
const today = () => new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** Banner agendado para começar depois de hoje: vai oculto e o navegador mostra no dia. */
export const isUpcoming = (banner: Banner) => Boolean(banner.startDate && banner.startDate.slice(0, 10) > today());

/**
 * Active banners for a placement within their date window, filtering slides per shop status.
 * Dates are also checked client-side so scheduled banners toggle without a rebuild.
 */
export const activeBanners = (placement: BannerPlacement, shapes?: BannerShape[]): Banner[] => {
	const now = today();
	const result: Banner[] = [];
	for (const banner of siteData.banners) {
		if (!banner.active || !banner.placement?.includes(placement)) continue;
		if (banner.endDate && banner.endDate.slice(0, 10) < now) continue;
		const slides = filterBannerSlides(banner, siteData.shop.enabled);
		if (slides.length === 0) continue;
		const filtered = { ...banner, slides };
		if (shapes && !shapes.includes(bannerFrame(filtered).shape)) continue;
		result.push(filtered);
	}
	return result;
};
