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
 *   pnpm sandbox:pdv   (= pnpm sandbox --pdv)
 *
 * Same, but also starts the real PDV (`npm run dev` in its repository, against its own local database) in place of
 * the fake store PC, and uses a persistent local Postgres for the site, so both keep their sync state between runs.
 * Reads `.env.sandbox.local`: SANDBOX_DATABASE_URL (a local database, never Neon), SANDBOX_PDV_TOKEN (32+
 * characters) and SANDBOX_PDV_DIR (default ../jokenpo-pdv). The PDV gets the site URL and token from here, and its
 * Mercado Pago, NF-e search and backup task are switched off; its .env must point at a local database.
 * With SANDBOX_MP_ACCESS_TOKEN and SANDBOX_MP_PUBLIC_KEY (the app's *test* credentials) the site uses Mercado Pago's
 * test environment instead of the fake one; the token is checked to belong to a test user before anything starts.
 * Webhooks cannot reach localhost, so payments arrive by the site's polling, as a fallback does in production.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
let pdvDir;
let mpTest;
let pdv;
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
	pdvDir = resolve(process.env.SANDBOX_PDV_DIR ?? '../jokenpo-pdv');
	const pdvEnvFile = join(pdvDir, '.env');
	const pdvDb = existsSync(pdvEnvFile) ? (readFileSync(pdvEnvFile, 'utf8').match(/^DATABASE_URL="?([^"\n]+)/m)?.[1] ?? '') : '';
	if (!['localhost', '127.0.0.1', '[::1]'].includes(URL.canParse(pdvDb) ? new URL(pdvDb).hostname : '')) {
		console.error(`pnpm sandbox --pdv: ${pdvEnvFile} must exist with DATABASE_URL on a local database (set SANDBOX_PDV_DIR).`);
		process.exit(1);
	}
	if (process.env.SANDBOX_MP_ACCESS_TOKEN) {
		mpTest = { token: process.env.SANDBOX_MP_ACCESS_TOKEN, publicKey: process.env.SANDBOX_MP_PUBLIC_KEY ?? '' };
		const me = await fetch('https://api.mercadopago.com/users/me', { headers: { Authorization: `Bearer ${mpTest.token}` } })
			.then((r) => (r.ok ? r.json() : {}))
			.catch(() => ({}));
		if (!me.tags?.includes('test_user')) {
			console.error('pnpm sandbox --pdv: SANDBOX_MP_ACCESS_TOKEN is not a Mercado Pago test user token. Use the test credentials only.');
			process.exit(1);
		}
		if (!mpTest.publicKey) {
			console.error('pnpm sandbox --pdv: set SANDBOX_MP_PUBLIC_KEY (test Public Key) next to SANDBOX_MP_ACCESS_TOKEN.');
			process.exit(1);
		}
		mpTest.seller = me.nickname;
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

if (mpTest) Object.assign(env, { MP_ACCESS_TOKEN: mpTest.token, MP_PUBLIC_KEY: mpTest.publicKey, MP_API_URL: '' });
const mp = mpTest ? null : await startFakeMercadoPago({ port: mpPort, siteUrl, log: say('mercado pago') });

const astro = spawn('pnpm', ['exec', 'astro', 'dev', '--port', String(sitePort)], { env, stdio: ['ignore', 'pipe', 'inherit'] });
// Also saved to sandbox.log (gitignored), so e-mails can be searched from another terminal
const siteLog = createWriteStream('sandbox.log');
astro.stdout.on('data', (chunk) => {
	process.stdout.write(chunk);
	siteLog.write(chunk);
});

let stopping = false;
const stop = async () => {
	if (stopping) return;
	stopping = true;
	astro.kill('SIGINT');
	// When run by an agent (no terminal), astro dev detaches into the background: stop that one too
	await new Promise((resolve) => spawn('pnpm', ['exec', 'astro', 'dev', 'stop'], { stdio: 'ignore' }).on('exit', resolve));
	if (pdv) {
		try {
			process.kill(-pdv.pid, 'SIGINT'); // the whole group: npm, next and its workers
		} catch {
			/* already gone */
		}
	}
	mp?.close();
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
	const pdvPort = Number(process.env.SANDBOX_PDV_PORT ?? 3000);
	// Process env wins over the PDV's .env in Next: sync only to this site, nothing else real
	const pdvEnv = {
		...process.env,
		PORT: String(pdvPort),
		SITE_SYNC_URL: siteUrl,
		SITE_SYNC_TOKEN: token,
		SITE_SYNC_ATIVO: 'true',
		MP_ACCESS_TOKEN: '',
		MP_TERMINAL_ID: '',
		NFE_AMBIENTE: '2',
		NFE_BUSCA_AUTOMATICA: 'false',
		BACKUP_AO_FECHAR_CAIXA: 'false',
	};
	pdv = spawn('npm', ['run', 'dev'], { cwd: pdvDir, env: pdvEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
	const pdvLog = say('pdv');
	for (const stream of [pdv.stdout, pdv.stderr]) {
		stream.on('data', (chunk) => String(chunk).split('\n').filter((line) => line.trim()).forEach((line) => pdvLog(line)));
	}
	pdv.on('exit', (code) => {
		if (!stopping) pdvLog(`stopped (exit ${code})`);
	});
	console.log(`
\x1b[1mSandbox ready with the local PDV\x1b[0m
  PDV:             http://localhost:${pdvPort}   (${pdvDir})
  Shop:            ${siteUrl}/loja   (filled by the PDV's first sync, a few seconds after it starts)
  Membership:      ${siteUrl}/membros
  Mercado Pago:    ${mpTest ? `test environment (seller ${mpTest.seller}): pay with a test buyer and the test cards` : `fake, pay a Pix at http://127.0.0.1:${mpPort}/_pay`}
  Emails:          printed here as [sandbox mail], and saved: grep -A20 "sandbox mail" sandbox.log
  Ctrl+C stops everything; both databases keep their data.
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
  Login by e-mail link: the e-mail is printed here as [sandbox mail], and saved: grep -A20 "sandbox mail" sandbox.log. Sign-up tabs are limited to that subscription; the link opens everything for the e-mail.
  Ctrl+C stops everything.
`);
}
