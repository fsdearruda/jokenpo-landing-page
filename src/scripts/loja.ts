/**
 * /loja in the browser: the bag (localStorage `jokenpo:sacola`) in a drawer on every screen size, filters, live
 * stock, and the way out: checkout page (/loja/finalizar) or, with the store offline, the WhatsApp message.
 * The page passes its data in the `data-*` attributes of `.shop`.
 */
import { formatPrice, pixPrice, type PaymentRules } from '../lib/catalog';
import { registrar } from './analytics';
import { ehEstoque, gravarSacola, lerSacola, SACOLA_KEY, type Line } from './sacola';

const root = document.querySelector<HTMLElement>('.shop');
if (root) {
	const $ = <T extends Element = HTMLElement>(selector: string, scope: ParentNode = root) =>
		scope.querySelector<T>(selector)!;
	const mode = root.dataset.pdvMode;
	const maxQty = Number(root.dataset.maxQty) || 5;
	const lowStock = Number(root.dataset.lowStock) || 3;
	const optional = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
	const payment: PaymentRules = (() => {
		try {
			const bp = (JSON.parse(root.dataset.payment ?? '{}') as Partial<PaymentRules>).descontoPixBp;
			return { descontoPixBp: Number.isInteger(bp) ? (bp as number) : 0 };
		} catch {
			return { descontoPixBp: 0 };
		}
	})();
	/** Com desconto no Pix, o total vem nos dois meios. */
	const totalSentence = (pix: number, card: number) =>
		card > pix ? `${formatPrice(pix)} no Pix ou ${formatPrice(card)} no cartão` : formatPrice(card);

	const cards = new Map(
		[...root.querySelectorAll<HTMLElement>('.product-card')].map((card) => [card.dataset.id!, card]),
	);
	const cart = new Map<string, Line>();

	const cartEl = $('#sacola');
	const cartList = $<HTMLUListElement>('[data-role="cart-list"]');
	const cartEmpty = $('[data-role="cart-empty"]');
	const cartFoot = $('[data-role="cart-foot"]');
	const bar = $<HTMLButtonElement>('[data-role="cart-bar"]');
	// The header's bag button and the bottom tab's (phones): either opens the drawer
	const bagButtons = [...document.querySelectorAll<HTMLButtonElement>('button[data-header-bag]')];
	const lineTpl = $<HTMLTemplateElement>('[data-role="line-template"]');
	const backdrop = $('[data-role="cart-backdrop"]');
	const announce = $('[data-role="announce"]');

	const info = (id: string) => {
		const card = cards.get(id)!;
		return {
			title: card.dataset.title ?? '',
			price: Number(card.dataset.price),
			stock: Number(card.dataset.stock),
		};
	};
	const limit = (id: string) => Math.max(0, Math.min(info(id).stock, maxQty));
	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
	const totals = () => {
		let items = 0;
		let cents = 0;
		let card = 0;
		cart.forEach((line) => {
			const { price } = info(line.id);
			items += line.qty;
			cents += line.qty * pixPrice(price, payment); // total no Pix (o que aparece primeiro)
			card += line.qty * price; // o preço do PDV é o do cartão
		});
		return { items, cents, card };
	};

	/* Persistência local: a sacola sobrevive a um recarregamento. */
	// name and price go with the line, for the checkout summary (the server re-prices the order)
	const save = () => void gravarSacola([...cart.values()].map((line) => ({ ...line, title: info(line.id).title, price: info(line.id).price })));
	const restore = () => {
		cart.clear();
		lerSacola().forEach((line) => {
			if (!cards.has(line.id)) return;
			const qty = Math.min(line.qty, limit(line.id));
			if (qty > 0) cart.set(line.id, { id: line.id, qty });
		});
	};

	const pulseBar = () => {
		bar.classList.remove('is-pulse');
		void bar.offsetWidth;
		bar.classList.add('is-pulse');
	};

	/* Quantidade: um único ponto de mudança para card e sacola. */
	const setQty = (id: string, qty: number, origin: 'card' | 'cart') => {
		const { title } = info(id);
		const next = Math.max(0, Math.min(qty, limit(id)));
		const before = cart.get(id)?.qty ?? 0;
		if (next === 0) cart.delete(id);
		else cart.set(id, { id, qty: next });
		const sent = optional('[data-role="cart-sent"]');
		if (sent) sent.hidden = true;
		render();
		save();
		if (next === before && qty > before) announce.textContent = `Limite de ${plural(next, 'unidade', 'unidades')} de ${title}.`;
		else if (next === 0) announce.textContent = `${title} saiu da sacola.`;
		else announce.textContent = `${title}: ${next} na sacola. Total ${formatPrice(totals().cents)}.`;
		if (origin === 'card' && before === 0 && next > 0) {
			pulseBar();
			registrar('sacola-adicionar', { origem: 'vitrine', produto: title.slice(0, 200), categoria: cards.get(id)?.closest('li')?.dataset.category ?? '' });
		}
	};

	/* Cards */
	const syncCard = (card: HTMLElement) => {
		const id = card.dataset.id!;
		const stock = Number(card.dataset.stock);
		const qty = cart.get(id)?.qty ?? 0;
		const level = stock <= 0 ? 'out' : stock <= lowStock ? 'low' : 'ok';
		const add = $<HTMLButtonElement>('[data-role="add"]', card);
		const qtyBox = $('[data-role="qty"]', card);
		const stockEl = $('[data-role="stock"]', card);
		card.classList.toggle('is-in-cart', qty > 0);
		add.hidden = qty > 0;
		add.disabled = level === 'out';
		add.textContent = level === 'out' ? 'Esgotado' : 'Adicionar';
		qtyBox.hidden = qty === 0;
		$('[data-role="qty-value"]', card).textContent = `${qty} na sacola`;
		$<HTMLButtonElement>('[data-step="1"]', card).disabled = qty >= limit(id);
		stockEl.dataset.level = level;
		stockEl.textContent = { out: 'Esgotado', low: 'Últimas unidades', ok: 'Em estoque' }[level];
	};

	cards.forEach((card, id) => {
		$('[data-role="add"]', card).addEventListener('click', () => {
			setQty(id, 1, 'card');
			const plus = $<HTMLButtonElement>('[data-step="1"]', card);
			(plus.disabled ? $<HTMLButtonElement>('[data-step="-1"]', card) : plus).focus();
		});
		card.querySelectorAll<HTMLButtonElement>('.step-btn').forEach((button) => {
			button.addEventListener('click', () => {
				const next = (cart.get(id)?.qty ?? 0) + Number(button.dataset.step);
				setQty(id, next, 'card');
				if (next === 0) $<HTMLButtonElement>('[data-role="add"]', card).focus();
				else if (button.disabled) $<HTMLButtonElement>('[data-step="-1"]', card).focus();
			});
		});
	});

	/* Sacola */
	const lineTemplate = (line: Line) => {
		const { title, price } = info(line.id);
		const li = lineTpl.content.firstElementChild!.cloneNode(true) as HTMLLIElement;
		li.dataset.id = line.id;
		li.querySelector('.line-name')!.textContent = title;
		// lines use the Pix price, like the total below them (the card total has its own line)
		const unit = pixPrice(price, payment);
		li.querySelector('.line-unit')!.textContent = unit < price ? `${formatPrice(unit)} no Pix` : `${formatPrice(unit)} cada`;
		li.querySelector('.line-qty')!.setAttribute('aria-label', `Quantidade de ${title}`);
		li.querySelector('.line-qty-value')!.textContent = String(line.qty);
		li.querySelector('.line-price')!.textContent = formatPrice(unit * line.qty);
		const [minus, plus] = li.querySelectorAll<HTMLButtonElement>('.step-btn');
		minus.setAttribute('aria-label', `Tirar uma unidade de ${title}`);
		plus.setAttribute('aria-label', `Adicionar mais uma unidade de ${title}`);
		plus.disabled = line.qty >= limit(line.id);
		minus.addEventListener('click', () => {
			setQty(line.id, line.qty - 1, 'cart');
			focusLine(line.id, '[data-step="-1"]');
		});
		plus.addEventListener('click', () => {
			setQty(line.id, line.qty + 1, 'cart');
			focusLine(line.id, '[data-step="1"]');
		});
		const remove = li.querySelector<HTMLButtonElement>('.line-remove')!;
		remove.setAttribute('aria-label', `Remover ${title} da sacola`);
		remove.addEventListener('click', () => {
			setQty(line.id, 0, 'cart');
			focusLine(line.id, '.line-remove');
		});
		return li;
	};

	/** Mantém o foco no mesmo controle depois de redesenhar; se a linha sumiu, vai para o título. */
	const focusLine = (id: string, selector: string) => {
		const li = cartList.querySelector<HTMLElement>(`[data-id="${id}"]`);
		const target = li?.querySelector<HTMLButtonElement>(selector);
		if (target && !target.disabled) target.focus();
		else (li?.querySelector<HTMLButtonElement>('.line-remove') ?? $('#cart-heading')).focus();
	};

	/** Mensagem pronta pro WhatsApp da loja, no tom da marca e sem emoji. */
	function orderMessage(cents: number, card: number) {
		const lines = [...cart.values()].map((line) => {
			const { title, price } = info(line.id);
			const unit = line.qty > 1 ? ` (${formatPrice(price)} cada)` : '';
			return `${line.qty}x ${title}${unit} = ${formatPrice(price * line.qty)}`;
		});
		return [
			'Oi, Jokenpo! Quero fazer um pedido pra retirar na loja:',
			'',
			...lines,
			'',
			`Total: ${totalSentence(cents, card)}`,
			'',
			'Pode separar pra mim?',
		].join('\n');
	}

	function render() {
		const { items, cents, card } = totals();
		const empty = cart.size === 0;
		const cardLine = optional('[data-role="cart-card"]');
		if (cardLine) {
			cardLine.hidden = card <= cents;
			cardLine.replaceChildren('ou ', Object.assign(document.createElement('strong'), { textContent: formatPrice(card) }), ' no cartão');
		}
		cartList.replaceChildren(...[...cart.values()].map(lineTemplate));
		cartEmpty.hidden = !empty;
		cartFoot.hidden = empty;
		$('[data-role="cart-count"]').textContent = empty ? '' : `(${items})`;
		$('[data-role="cart-total"]').textContent = formatPrice(cents);
		$('[data-role="cart-items"]').textContent = empty ? '' : plural(items, 'item', 'itens');
		$('[data-role="bar-count"]').textContent = String(items);
		$('[data-role="bar-total"]').textContent = formatPrice(cents);
		bar.setAttribute('aria-label', `Ver sacola: ${plural(items, 'item', 'itens')}, ${formatPrice(cents)}`);
		bar.hidden = empty;
		cards.forEach(syncCard);
		const message = optional('[data-role="message"]');
		const link = optional<HTMLAnchorElement>('[data-role="whatsapp-link"]');
		if (message && link) {
			const text = orderMessage(cents, card);
			message.textContent = text;
			link.href = `https://wa.me/${root!.dataset.whatsapp}?text=${encodeURIComponent(text)}`;
		}
	}

	/* Bag drawer for all screen sizes. */
	let drawerOpen = false;
	let drawerTrigger: HTMLButtonElement | undefined;
	/**
	 * Modal drawer: everything outside it (header, the rest of the shop, footer, chat button) becomes inert, so
	 * keyboard and screen reader focus stay inside. Walks up from the drawer, marking each ancestor's siblings
	 * (the backdrop and the live announcer stay active).
	 */
	let inertedOutside: HTMLElement[] = [];
	const setOutsideInert = (on: boolean) => {
		inertedOutside.forEach((el) => (el.inert = false));
		inertedOutside = [];
		if (!on) return;
		for (let node: HTMLElement | null = cartEl; node && node !== document.body; node = node.parentElement) {
			for (const sibling of node.parentElement?.children ?? []) {
				if (sibling !== node && sibling instanceof HTMLElement && !sibling.inert && sibling !== backdrop && !sibling.matches('[aria-live]')) {
					sibling.inert = true;
					inertedOutside.push(sibling);
				}
			}
		}
	};
	const syncDrawer = () => {
		const open = drawerOpen;
		cartEl.classList.toggle('is-open', open);
		cartEl.inert = !open;
		backdrop.hidden = !open;
		bar.setAttribute('aria-expanded', String(open));
		document.documentElement.classList.toggle('cart-locked', open);
		setOutsideInert(open);
		if (open) {
			cartEl.setAttribute('role', 'dialog');
			cartEl.setAttribute('aria-modal', 'true');
		} else {
			cartEl.removeAttribute('role');
			cartEl.removeAttribute('aria-modal');
		}
	};
	const openDrawer = (trigger?: HTMLButtonElement) => {
		if (drawerOpen) return;
		registrar('sacola-abrir');
		drawerTrigger = trigger;
		drawerOpen = true;
		syncDrawer();
		$<HTMLButtonElement>('[data-role="cart-close"]').focus();
	};
	const closeDrawer = () => {
		if (!drawerOpen) return;
		drawerOpen = false;
		syncDrawer();
		// back to whatever opened it, if it is still on screen
		if (drawerTrigger && drawerTrigger.getClientRects().length) drawerTrigger.focus();
		else (bagButtons.find((b) => b.getClientRects().length) ?? bar).focus();
	};
	bar.addEventListener('click', () => openDrawer(bar));
	bagButtons.forEach((button) => button.addEventListener('click', () => openDrawer(button)));
	backdrop.addEventListener('click', closeDrawer);
	$('[data-role="cart-close"]').addEventListener('click', closeDrawer);
	document.addEventListener('keydown', (event) => {
		if (event.key === 'Escape') closeDrawer();
	});

	const catalogTools = optional('[data-catalog-tools]');
	if (catalogTools) {
		const filterButtons = [...catalogTools.querySelectorAll<HTMLButtonElement>('.filter-btn[data-filter]')];
		const cardFilters = optional<HTMLDetailsElement>('[data-card-filters]');
		const selects = [...catalogTools.querySelectorAll<HTMLSelectElement>('[data-carta-filtro]')];
		const search = $<HTMLInputElement>('[data-product-search]');
		const clearSearch = $<HTMLButtonElement>('[data-clear-search]');
		const clear = $<HTMLButtonElement>('[data-clear-filters]');
		const status = $('#filter-status');
		const noResults = $('[data-no-results]');
		const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
		const products = [...root.querySelectorAll<HTMLElement>('.product-grid > li')].map((item) => ({
			item,
			title: normalize($('.product-card', item).dataset.title ?? ''),
		}));
		let category = 'all';

		const applyFilters = () => {
			const terms = normalize(search.value.trim()).split(/\s+/);
			const attributes = selects.flatMap((select) =>
				select.value ? [[select.dataset.cartaFiltro!, select.value] as const] : [],
			);
			let visible = 0;
			for (const { item, title } of products) {
				const show =
					(category === 'all' || item.dataset.category === category) &&
					attributes.every(([field, value]) => item.dataset[field] === value) &&
					terms.every((term) => title.includes(term));
				item.hidden = !show;
				if (show) visible += 1;
			}
			for (const button of filterButtons) {
				const active = button.dataset.filter === category;
				button.classList.toggle('is-active', active);
				button.setAttribute('aria-pressed', String(active));
			}
			status.textContent = plural(visible, 'produto encontrado', 'produtos encontrados');
			noResults.hidden = visible > 0;
			clearSearch.hidden = search.value.length === 0;
			clear.hidden = category === 'all' && !search.value.trim() && attributes.length === 0;
		};

		const restoreFilters = () => {
			const params = new URLSearchParams(location.search);
			const requestedCategory = params.get('categoria');
			category = filterButtons.some((button) => button.dataset.filter === requestedCategory)
				? requestedCategory!
				: 'all';
			search.value = (params.get('q') ?? params.get('busca') ?? '').slice(0, search.maxLength);
			for (const select of selects) {
				select.value = params.get(select.dataset.cartaFiltro!) ?? '';
				if (select.selectedIndex < 0) select.selectedIndex = 0;
			}
			if (cardFilters && selects.some((select) => select.value)) cardFilters.open = true;
			applyFilters();
		};

		const updateFilters = (method: 'pushState' | 'replaceState') => {
			const url = new URL(location.href);
			url.searchParams.delete('busca');
			const values = [
				['q', search.value.trim()],
				['categoria', category === 'all' ? '' : category],
				...selects.map((select) => [select.dataset.cartaFiltro!, select.value]),
			];
			for (const [key, value] of values) {
				if (value) url.searchParams.set(key, value);
				else url.searchParams.delete(key);
			}
			if (url.href !== location.href) history[method](history.state, '', url);
			applyFilters();
		};

		search.addEventListener('input', () => updateFilters('replaceState'));
		clearSearch.addEventListener('click', () => {
			search.value = '';
			search.focus();
			updateFilters('replaceState');
		});
		clear.addEventListener('click', () => {
			category = 'all';
			search.value = '';
			for (const select of selects) select.value = '';
			search.focus();
			updateFilters('replaceState');
		});
		for (const button of filterButtons) {
			button.addEventListener('click', () => {
				category = button.dataset.filter ?? 'all';
				registrar('loja-filtro', { tipo: 'categoria', valor: category });
				updateFilters('replaceState');
			});
		}
		for (const select of selects) {
			select.addEventListener('change', () => {
				if (select.value) registrar('loja-filtro', { tipo: select.dataset.cartaFiltro ?? 'carta', valor: select.value });
				updateFilters('pushState');
			});
		}

		restoreFilters();
		catalogTools.hidden = false;
		window.addEventListener('popstate', restoreFilters);
	}

	/** Redesenha o bloco de preço quando o PDV manda um preço novo. */
	const paintPrice = (card: HTMLElement) => {
		const price = Number(card.dataset.price);
		const before = Number(card.dataset.compare) || 0;
		const beforeEl = $('[data-role="price-before"]', card);
		beforeEl.hidden = before <= price;
		const beforeText = beforeEl.querySelector('s');
		if (beforeText && before > price) beforeText.textContent = formatPrice(pixPrice(before, payment));
		$('[data-role="price-pix"]', card).textContent = formatPrice(pixPrice(price, payment));
		const cardEl = card.querySelector('[data-role="price-card"]');
		if (cardEl) cardEl.textContent = formatPrice(price);
	};

	const refreshStock = async () => {
		try {
			const response = await fetch('/api/pdv/estoque', { headers: { accept: 'application/json' } });
			if (!response.ok) return;
			const body: unknown = await response.json();
			const items = Array.isArray(body) ? body.filter(ehEstoque) : [];
			const seen = new Set<string>();
			items.forEach(({ produtoId, disponivel, precoCentavos }) => {
				const card = cards.get(produtoId);
				if (!card) return;
				seen.add(produtoId);
				card.dataset.stock = String(disponivel);
				if (precoCentavos && precoCentavos !== Number(card.dataset.price)) {
					card.dataset.price = String(precoCentavos);
					paintPrice(card);
				}
			});
			// Produto que saiu do catálogo no PDV fica como esgotado até a página recarregar
			if (mode === 'live') cards.forEach((card, id) => !seen.has(id) && (card.dataset.stock = '0'));
			cart.forEach((line) => {
				const max = limit(line.id);
				if (max === 0) cart.delete(line.id);
				else if (line.qty > max) line.qty = max;
			});
			render();
			save();
		} catch {
			/* Mantém o estoque estático da página. */
		}
	};

	/* Envio pelo WhatsApp (modo sem PDV): a sacola fica até o cliente esvaziar, caso precise reenviar. */
	optional('[data-role="checkout-link"]')?.addEventListener('click', () => registrar('checkout-iniciar', { itens: totals().items }));
	optional('[data-role="whatsapp-link"]')?.addEventListener('click', () => {
		$('[data-role="cart-sent"]').hidden = false;
	});
	optional('[data-role="cart-clear"]')?.addEventListener('click', () => {
		cart.clear();
		save();
		render();
		$('[data-role="cart-sent"]').hidden = true;
		announce.textContent = 'Sacola esvaziada.';
		$('#cart-heading').focus();
	});

	// Com pedido no site, a vitrine atualiza estoque e preço ao vivo.
	if (mode === 'live') {
		const schedule = (cb: () => void) =>
			'requestIdleCallback' in window ? requestIdleCallback(cb) : setTimeout(cb, 300);
		schedule(() => void refreshStock());
	}

	restore();
	render();
	window.addEventListener('storage', (event) => {
		if (event.key !== SACOLA_KEY && event.key !== null) return;
		restore();
		render();
	});
	syncDrawer();
	// coming from a product page (/loja#sacola): open the bag
	if (location.hash === '#sacola') openDrawer();
}
