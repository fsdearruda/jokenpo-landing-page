/**
 * Fake Mercado Pago for the local sandbox: just enough of the Orders API (Pix) and preapproval (card subscription)
 * for the site's flows. Nothing leaves the machine.
 *
 * Cards (Orders API) answer by token, like the sandbox payment form sends: tok-ok approves, tok-analise stays in
 * review (approve it on /_pay), anything else is refused.
 *
 * Extra routes for the tester:
 *   GET  /_pay               page listing open Pix orders, cards in review and pending card subscriptions
 *   POST /_pay/order/<id>    marks a Pix order (or a card in review) as paid (no id: the latest one)
 *   GET  /_checkout/<id>     the "card checkout" a subscription's init_point points to
 *   GET  /_preference/<id>   the "Mercado Pago balance" page of a checkout preference
 *
 * Paying sends the webhook to the site (unsigned: the sandbox runs without MP_WEBHOOK_SECRET), and the site also
 * finds the payment by polling, as in production.
 */
import { randomUUID } from 'node:crypto';
import http from 'node:http';

// 16x16 placeholder PNG standing in for the QR code
const QR_PNG =
	'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQAQMAAAAlPW0iAAAABlBMVEUAAAD///+l2Z/dAAAAM0lEQVR4nGP4/5/h/1+G/58ZDrAz3D/McH8yw83NDDeMMNzcjHDDMMMN4QwX/gMAR4EVbDOMFbYAAAAASUVORK5CYII=';

export function startFakeMercadoPago({ port, siteUrl, log = console.log }) {
	const orders = new Map();
	const preapprovals = new Map();
	const authorizedPayments = new Map();
	const payments = new Map();
	const preferences = new Map();
	let counter = 0;
	const base = `http://127.0.0.1:${port}`;

	const notify = (type, id) =>
		fetch(`${siteUrl}/api/mercadopago/webhook?type=${type}&data.id=${id}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ type, data: { id } }),
		})
			.then((r) => log(`webhook ${type} ${id}: HTTP ${r.status}`))
			.catch((e) => log(`webhook ${type} ${id} failed: ${e.message}`));

	const payOrder = (order) => {
		Object.assign(order, { status: 'processed', status_detail: 'accredited', total_paid_amount: order.total_amount });
		order.transactions.payments[0].status = 'processed';
		void notify('order', order.id);
	};

	const authorizeCard = (pre) => {
		pre.status = 'authorized';
		const paymentId = String(9_000_000 + ++counter);
		const chargeId = String(7_000_000 + counter);
		payments.set(paymentId, { id: paymentId, status: 'approved', transaction_amount: pre.auto_recurring.transaction_amount, date_approved: new Date().toISOString() });
		authorizedPayments.set(chargeId, { id: chargeId, preapproval_id: pre.id, payment: { id: paymentId, status: 'approved' }, transaction_amount: pre.auto_recurring.transaction_amount });
		void notify('subscription_preapproval', pre.id).then(() => notify('subscription_authorized_payment', chargeId));
	};

	const page = (title, body) =>
		`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>body{font:16px system-ui;max-width:40rem;margin:2rem auto;padding:0 1rem}button{font:inherit;padding:.6rem 1rem;margin:.25rem 0;cursor:pointer}li{margin:.75rem 0}code{font-size:.85em}</style>
<h1>${title}</h1><p><small>Fake Mercado Pago (local sandbox)</small></p>${body}`;

	const server = http.createServer(async (req, res) => {
		let raw = '';
		for await (const chunk of req) raw += chunk;
		const url = new URL(req.url ?? '/', base);
		const send = (status, body, type = 'application/json') => {
			res.writeHead(status, { 'content-type': type });
			res.end(type === 'application/json' ? JSON.stringify(body) : body);
		};
		const body = raw ? JSON.parse(raw) : {};
		if (!url.pathname.startsWith('/_')) log(`${req.method} ${url.pathname}`);

		// ── Orders API (Pix) ──
		if (req.method === 'POST' && url.pathname === '/v1/orders' && body.transactions?.payments?.[0]?.payment_method?.type !== 'bank_transfer') {
			const id = `ORDSANDBOX${++counter}`;
			const method = body.transactions.payments[0].payment_method;
			const [status, detail] = method.token === 'tok-ok' ? ['processed', 'accredited'] : method.token === 'tok-analise' ? ['processing', 'in_review'] : ['failed', 'insufficient_amount'];
			const order = {
				id,
				status,
				status_detail: detail,
				external_reference: body.external_reference,
				description: body.description,
				total_amount: body.total_amount,
				...(status === 'processed' ? { total_paid_amount: body.total_amount } : {}),
				transactions: { payments: [{ id: `PAYSANDBOX${counter}`, status, amount: body.total_amount, payment_method: { id: method.id, type: method.type, installments: method.installments } }] },
			};
			orders.set(id, order);
			log(`card ${method.type} ${method.id} x${method.installments}: ${status}`);
			return send(201, order);
		}
		if (req.method === 'POST' && url.pathname === '/v1/orders') {
			const id = `ORDSANDBOX${++counter}`;
			const order = {
				id,
				status: 'action_required',
				status_detail: 'waiting_transfer',
				external_reference: body.external_reference,
				description: body.description,
				total_amount: body.total_amount,
				transactions: {
					payments: [
						{
							id: `PAYSANDBOX${counter}`,
							status: 'action_required',
							amount: body.total_amount,
							date_of_expiration: new Date(Date.now() + 30 * 60_000).toISOString(),
							payment_method: { id: 'pix', type: 'bank_transfer', qr_code: `00020126580014br.gov.bcb.pix0136sandbox-${id}5204000053039865802BR5925JOKENPO6005NATAL6304ABCD`, qr_code_base64: QR_PNG, ticket_url: `${base}/_pay` },
						},
					],
				},
			};
			orders.set(id, order);
			return send(201, order);
		}
		const orderRoute = /^\/v1\/orders\/([^/]+)(?:\/(cancel|refund))?$/.exec(url.pathname);
		if (orderRoute) {
			const order = orders.get(orderRoute[1]);
			if (!order) return send(404, { message: 'order not found' });
			if (orderRoute[2] === 'cancel') order.status = 'canceled';
			if (orderRoute[2] === 'refund') order.status = 'refunded';
			return send(200, order);
		}

		// ── Preapproval (card subscription) ──
		if (req.method === 'POST' && url.pathname === '/preapproval') {
			const id = `presandbox${randomUUID().slice(0, 8)}`;
			// Card token from the checkout page (status authorized): tok-ok charges the first month, or schedules if start_date is future; anything else is refused
			if (body.card_token_id) {
				if (body.card_token_id !== 'tok-ok') return send(400, { message: 'Card token rejected (sandbox)', status: 400 });
				const startAt = Date.parse(body.auto_recurring?.start_date ?? '');
				const deferred = Number.isFinite(startAt) && startAt > Date.now() + 60_000;
				const pre = { ...body, id, status: deferred ? 'authorized' : 'pending' };
				preapprovals.set(id, pre);
				if (deferred) {
					log(`card subscription ${id} scheduled for ${body.auto_recurring.start_date} (R$ ${body.auto_recurring.transaction_amount}/month)`);
					void notify('subscription_preapproval', id);
				} else {
					authorizeCard(pre);
				}
				return send(201, pre);
			}
			const pre = { ...body, id, status: 'pending', init_point: `${base}/_checkout/${id}` };
			preapprovals.set(id, pre);
			return send(201, pre);
		}
		const preRoute = /^\/preapproval\/([^/]+)$/.exec(url.pathname);
		if (preRoute) {
			const pre = preapprovals.get(preRoute[1]);
			if (!pre) return send(404, { message: 'preapproval not found' });
			if (req.method === 'PUT' && body.status) pre.status = body.status;
			return send(200, pre);
		}
		const chargeRoute = /^\/authorized_payments\/([^/]+)$/.exec(url.pathname);
		if (chargeRoute) return authorizedPayments.has(chargeRoute[1]) ? send(200, authorizedPayments.get(chargeRoute[1])) : send(404, {});
		// ── Checkout Pro preference (Mercado Pago balance in the checkout) ──
		if (req.method === 'POST' && url.pathname === '/checkout/preferences') {
			const id = `prefsandbox${++counter}`;
			preferences.set(id, { ...body, id });
			return send(201, { id, init_point: `${base}/_preference/${id}` });
		}
		const refundRoute = /^\/v1\/payments\/([^/]+)\/refunds$/.exec(url.pathname);
		if (refundRoute && req.method === 'POST') {
			const payment = payments.get(refundRoute[1]);
			if (!payment) return send(404, {});
			payment.status = 'refunded';
			log(`payment ${payment.id} refunded`);
			return send(201, { id: counter, payment_id: payment.id, status: 'approved' });
		}
		const paymentRoute = /^\/v1\/payments\/([^/]+)$/.exec(url.pathname);
		if (paymentRoute) return payments.has(paymentRoute[1]) ? send(200, payments.get(paymentRoute[1])) : send(404, {});

		// ── Tester pages ──
		if (url.pathname === '/_pay' && req.method === 'GET') {
			const open = [...orders.values()].filter((o) => o.status === 'action_required' || o.status === 'processing').reverse();
			const cards = [...preapprovals.values()].filter((p) => p.status === 'pending').reverse();
			const items = [
				...open.map((o) => `<li><b>${o.status === 'processing' ? 'Card in review' : 'Pix'} R$ ${o.total_amount}</b> · ${o.description ?? ''}<br><code>${o.id}</code><form method="post" action="/_pay/order/${o.id}"><button>Pay this Pix</button></form></li>`),
				...cards.map((p) => `<li><b>Card subscription R$ ${p.auto_recurring.transaction_amount}/month</b> · ${p.payer_email}<br><a href="/_checkout/${p.id}">Open card checkout</a></li>`),
			];
			return send(200, page('Pending payments', items.length ? `<ul>${items.join('')}</ul>` : '<p>Nothing to pay. Generate a Pix on the site first, then reload.</p>'), 'text/html; charset=utf-8');
		}
		const payRoute = /^\/_pay\/order(?:\/(.+))?$/.exec(url.pathname);
		if (payRoute && req.method === 'POST') {
			const order = payRoute[1] ? orders.get(payRoute[1]) : [...orders.values()].at(-1);
			if (!order) return send(404, { message: 'no order' });
			payOrder(order);
			log(`Pix ${order.id} paid (R$ ${order.total_amount})`);
			if (req.headers['content-type']?.includes('form')) {
				res.writeHead(303, { location: '/_pay' });
				return res.end();
			}
			return send(200, order);
		}
		const preferencePage = /^\/_preference\/([^/]+)$/.exec(url.pathname);
		if (preferencePage) {
			const pref = preferences.get(preferencePage[1]);
			if (!pref) return send(404, page('Not found', '<p>Unknown preference.</p>'), 'text/html; charset=utf-8');
			const back = pref.back_urls?.success ?? siteUrl;
			if (req.method === 'POST') {
				const id = String(8_000_000 + ++counter);
				payments.set(id, {
					id,
					status: 'approved',
					transaction_amount: pref.items[0].unit_price,
					date_approved: new Date().toISOString(),
					external_reference: pref.external_reference,
					payment_type_id: 'account_money',
					metadata: pref.metadata,
				});
				log(`Mercado Pago balance payment ${id} approved (R$ ${pref.items[0].unit_price})`);
				void notify('payment', id);
				res.writeHead(303, { location: back });
				return res.end();
			}
			return send(
				200,
				page('Mercado Pago', `<p>${pref.items[0].title}<br><b>R$ ${pref.items[0].unit_price}</b></p><form method="post"><button>Pay with balance (test)</button></form><p><a href="${back}">Go back</a></p>`),
				'text/html; charset=utf-8',
			);
		}
		const checkout = /^\/_checkout\/([^/]+)$/.exec(url.pathname);
		if (checkout) {
			const pre = preapprovals.get(checkout[1]);
			if (!pre) return send(404, page('Not found', '<p>Unknown subscription.</p>'), 'text/html; charset=utf-8');
			if (req.method === 'POST') {
				authorizeCard(pre);
				log(`card subscription ${pre.id} authorized (R$ ${pre.auto_recurring.transaction_amount}/month)`);
				res.writeHead(303, { location: pre.back_url || siteUrl });
				return res.end();
			}
			return send(
				200,
				page(
					'Card checkout',
					`<p>${pre.reason}<br><b>R$ ${pre.auto_recurring.transaction_amount} per month</b> · ${pre.payer_email}</p>
<form method="post"><button>Approve card (test)</button></form><p><a href="${pre.back_url || siteUrl}">Give up and go back</a></p>`,
				),
				'text/html; charset=utf-8',
			);
		}
		send(404, { message: `not simulated: ${req.method} ${url.pathname}` });
	});
	return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
