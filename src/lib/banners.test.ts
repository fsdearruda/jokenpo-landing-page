import { describe, expect, it, vi } from 'vitest';

vi.mock('./content', () => ({
	site: {
		shop: { enabled: false },
		banners: [],
	},
}));

import { bannerFrame, filterBannerSlides, resolveSlideLink, type Banner } from './banners';

describe('banner helpers', () => {
	it('resolveSlideLink prefers slide link over banner-level link and trims blanks', () => {
		expect(resolveSlideLink({ link: '/loja' }, { link: '/membros' })).toBe('/membros');
		expect(resolveSlideLink({ link: '/loja' }, { link: '   ' })).toBe('/loja');
		expect(resolveSlideLink({ link: '' }, {})).toBeUndefined();
	});

	it('filterBannerSlides hides shop slides when shop is disabled and drops empty slides', () => {
		const banner: Pick<Banner, 'link' | 'slides'> = {
			link: '',
			slides: [
				{ src: '', title: 'Promoções', link: '/loja', alt: 'Loja' },
				{ src: '', title: 'Eventos', link: '/#agenda', alt: 'Eventos' },
				{ src: '', title: 'Membros', link: '/membros', alt: 'Membros' },
				{ src: '', title: '', link: '/membros', alt: 'Vazio' },
			],
		};

		expect(filterBannerSlides(banner, false).map((s) => s.title)).toEqual(['Eventos', 'Membros']);
		expect(filterBannerSlides(banner, true).map((s) => s.title)).toEqual(['Promoções', 'Eventos', 'Membros']);
	});

	it('filterBannerSlides drops all slides when banner-level link targets shop and shop is disabled', () => {
		const banner: Pick<Banner, 'link' | 'slides'> = {
			link: 'https://jokenpo.cards/loja/produto-1',
			slides: [{ src: 'https://example.com/banner.webp', alt: 'Promo' }],
		};

		expect(filterBannerSlides(banner, false)).toHaveLength(0);
		expect(filterBannerSlides(banner, true)).toHaveLength(1);
	});

	it('bannerFrame returns 3:1 wide for editorial slides without src', () => {
		const banner: Banner = {
			title: 'Destaques',
			active: true,
			placement: ['topo'],
			slides: [{ src: '', title: 'Eventos', alt: 'Eventos' }],
		};

		expect(bannerFrame(banner)).toEqual({ ratio: '3 / 1', shape: 'wide' });
	});
});
