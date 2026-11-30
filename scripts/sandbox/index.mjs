#!/usr/bin/env node
/**
 * Local sandbox: the whole shop and membership flow on this machine, with no real money, database or email.
 *
 *   pnpm sandbox
 *
 * Starts an in-memory Postgres (PGlite), runs the migrations, starts a fake Mercado Pago and the dev server,
 * then plays the store PC (catalog, plans, order confirmations). Ctrl+C stops everything; data is not kept.
 *
 * Ports: site 4321, database 55432, fake Mercado Pago 55433 (override with SANDBOX_SITE_PORT, SANDBOX_DB_PORT,
 * SANDBOX_MP_PORT).
 *
 *   pnpm sandbox --pdv
 *
 * Same, but with the real PDV (run locally, against its own copy of the database) in place of the fake store PC,
 * and a persistent local Postgres for the site, so both keep their sync state between runs. Reads
 * `.env.sandbox.local`: SANDBOX_DATABASE_URL (a local database, never Neon) and SANDBOX_PDV_TOKEN (32+ characters,
 * the same value as SITE_SYNC_TOKEN in the PDV's .env, with SITE_SYNC_URL pointing at this site).
 */
import { spawn } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { startFakeMercadoPago } from './fake-mercadopago.mjs';
import { fakeStorePc } from './fake-store-pc.mjs';

const sitePort = Number(process.env.SANDBOX_SITE_PORT ?? 4321);
const dbPort = Number(process.env.SANDBOX_DB_PORT ?? 55432);
const mpPort = Number(process.env.SANDBOX_MP_PORT ?? 55433);
const siteUrl = `http://localhost:${sitePort}`;
const say = (who) => (message) => console.log(`\x1b[2m[${who}]\x1b[0m ${message}`);
const withPdv = process.argv.includes('--pdv');

let token = 'sandbox-token-'.padEnd(48, 'x');
let databaseUrl;
let db;
let dbServer;
if (withPdv) {
	try {
		process.loadEnvFile('.env.sandbox.local');
	} catch {
		/* missing file: the checks below explain what to set */
	}
	databaseUrl = process.env.SANDBOX_DATABASE_URL ?? '';
	token = process.env.SANDBOX_PDV_TOKEN ?? '';
	const host = URL.canParse(databaseUrl) ? new URL(databaseUrl).hostname : '';
	if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
		console.error('pnpm sandbox --pdv: set SANDBOX_DATABASE_URL in .env.sandbox.local to a local Postgres database.');
		process.exit(1);
	}
	if (token.length < 32) {
		console.error('pnpm sandbox --pdv: set SANDBOX_PDV_TOKEN in .env.sandbox.local (32+ characters, same as the PDV SITE_SYNC_TOKEN).');
		process.exit(1);
	}
} else {
	db = await PGlite.create({ extensions: { pg_trgm } });
	dbServer = new PGLiteSocketServer({ db, port: dbPort, host: '127.0.0.1', maxConnections: 10 });
	await dbServer.start();
	databaseUrl = `postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres`;
}

// Values here win over .env / .env.local, so the sandbox never touches the real database, Mercado Pago or Resend
const env = {
	...process.env,
	DATABASE_URL: databaseUrl,
	DATABASE_URL_UNPOOLED: '',
	VERCEL_ENV: '',
	PDV_SYNC_TOKEN: token,
	IP_HASH_SECRET: 'sandbox',
	MP_ACCESS_TOKEN: 'APP_USR-sandbox-0000000000000000',
	MP_PUBLIC_KEY: 'SANDBOX-public-key', // the checkout shows a stand-in payment form (dev only)
	MP_WEBHOOK_SECRET: '',
	MP_API_URL: `http://127.0.0.1:${mpPort}`,
	RESEND_API_KEY: '',
	BLOB_READ_WRITE_TOKEN: '', // product photos the PDV sends are refused instead of landing in the real Blob store
	PUBLIC_UMAMI_WEBSITE_ID: '', // no analytics events from local runs
	SANDBOX_MAIL: '1',
	CRON_SECRET: 'sandbox',
	SANDBOX_SHOP: '1',
	PUBLIC_SITE_URL: siteUrl, // links in emails and the card checkout's "back" button point here
};

const run = (args, options = {}) =>
	new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { env, stdio: 'inherit', ...options });
		child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${args.join(' ')} exited with ${code}`))));
	});
await run(['scripts/db-migrate.mjs']);

const mp = await startFakeMercadoPago({ port: mpPort, siteUrl, log: say('mercado pago') });

const astro = spawn('pnpm', ['exec', 'astro', 'dev', '--port', String(sitePort)], { env, stdio: ['ignore', 'pipe', 'inherit'] });
astro.stdout.on('data', (chunk) => process.stdout.write(chunk));

let stopping = false;
const stop = async () => {
	if (stopping) return;
	stopping = true;
	astro.kill('SIGINT');
	// When run by an agent (no terminal), astro dev detaches into the background: stop that one too
	await new Promise((resolve) => spawn('pnpm', ['exec', 'astro', 'dev', 'stop'], { stdio: 'ignore' }).on('exit', resolve));
	mp.close();
	await dbServer?.stop().catch(() => {});
	await db?.close().catch(() => {});
	process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
astro.on('exit', (code) => code !== 0 && stop());

// Wait for the dev server, then act as the store PC
for (let i = 0; ; i++) {
	try {
		if ((await fetch(`${siteUrl}/`)).ok) break;
	} catch {
		/* not up yet */
	}
	if (i > 120) throw new Error('dev server did not start');
	await new Promise((r) => setTimeout(r, 500));
}
if (withPdv) {
	console.log(`
\x1b[1mSandbox ready, waiting for the local PDV\x1b[0m
  Shop:            ${siteUrl}/loja   (empty until the PDV sends its first stock)
  Membership:      ${siteUrl}/membros
  Pay a Pix:       http://127.0.0.1:${mpPort}/_pay   (the fake Mercado Pago)
  PDV .env:        SITE_SYNC_URL="${siteUrl}" and SITE_SYNC_TOKEN = SANDBOX_PDV_TOKEN, then npm run dev in the PDV
  Emails are printed in the site log: pnpm exec astro dev logs | grep -A8 "sandbox mail"
  Ctrl+C stops everything; the site database keeps its data.
`);
} else {
	const store = fakeStorePc({ siteUrl, token, log: say('store pc') });
	await store.sendStock();
	setInterval(() => store.sendStock().catch((e) => say('store pc')(e.message)), 60_000);
	setInterval(() => store.applyEvents().catch((e) => say('store pc')(e.message)), 3_000);

	console.log(`
\x1b[1mSandbox ready\x1b[0m
  Shop:            ${siteUrl}/loja
  Membership:      ${siteUrl}/membros
  Checkout:        add items, open the bag, Finalizar compra; the payment form has test cards, Pix and balance
  Pay a Pix:       http://127.0.0.1:${mpPort}/_pay   (the fake Mercado Pago)
  Emails are not sent (no Resend key): after signing up you land on the member page directly, so keep that tab.
  Login by e-mail link: the e-mail is printed in the site log: pnpm exec astro dev logs | grep -A8 "sandbox mail". Sign-up tabs are limited to that subscription; the link opens everything for the e-mail.
  Ctrl+C stops everything.
`);
}
