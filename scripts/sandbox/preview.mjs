#!/usr/bin/env node
/**
 * The local PDV against the `develop` preview on Vercel (Mercado Pago test credentials there):
 *
 *   pnpm sandbox:preview
 *
 * Runs `next dev` in the PDV repository (SANDBOX_PDV_DIR in `.env.sandbox.local`, default ../jokenpo-pdv) with its
 * `.env.preview` on top of `.env`: its own local database, the preview URL, the preview's PDV_SYNC_TOKEN and the
 * Vercel protection bypass. Refuses to start unless the database is local and the site is a Vercel preview, and
 * forces the card machine, NF-e search and backup task off. Ctrl+C stops it.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

try {
	process.loadEnvFile('.env.sandbox.local');
} catch {
	/* missing file: use the default PDV folder */
}
const pdvDir = resolve(process.env.SANDBOX_PDV_DIR ?? '../jokenpo-pdv');
const envFile = join(pdvDir, '.env.preview');
if (!existsSync(envFile)) {
	console.error(`pnpm sandbox:preview: ${envFile} not found (see README, "Mercado Pago de teste no preview").`);
	process.exit(1);
}
const preview = parseEnv(readFileSync(envFile, 'utf8'));

const hostOf = (url) => (URL.canParse(url ?? '') ? new URL(url).hostname : '');
const problems = [];
if (!['localhost', '127.0.0.1', '[::1]'].includes(hostOf(preview.DATABASE_URL))) problems.push('DATABASE_URL must be a local database');
if (!hostOf(preview.SITE_SYNC_URL).endsWith('.vercel.app')) problems.push('SITE_SYNC_URL must be a Vercel preview (never jokenpo.cards)');
if ((preview.SITE_SYNC_TOKEN ?? '').length < 32) problems.push('SITE_SYNC_TOKEN must have 32+ characters');
if (!preview.SITE_SYNC_BYPASS) problems.push('SITE_SYNC_BYPASS (Vercel protection bypass) is missing');
if (problems.length) {
	console.error(`pnpm sandbox:preview: fix ${envFile}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
	process.exit(1);
}

const port = preview.PORT ?? '3001';
// Process env wins over the PDV's .env in Next
const env = {
	...process.env,
	...preview,
	PORT: port,
	SITE_SYNC_ATIVO: 'true',
	MP_ACCESS_TOKEN: '',
	MP_TERMINAL_ID: '',
	NFE_AMBIENTE: '2',
	NFE_BUSCA_AUTOMATICA: 'false',
	BACKUP_AO_FECHAR_CAIXA: 'false',
};

console.log(`
\x1b[1mLocal PDV against the develop preview\x1b[0m
  PDV:      http://localhost:${port}
  Site:     ${preview.SITE_SYNC_URL}   (log in to Vercel in the browser)
  Pay with a Mercado Pago test buyer and test cards; the PDV closes the order on its next sync.
  Ctrl+C stops it.
`);
const pdv = spawn('npm', ['run', 'dev'], { cwd: pdvDir, env, stdio: 'inherit' });
pdv.on('exit', (code) => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => pdv.kill(signal));
