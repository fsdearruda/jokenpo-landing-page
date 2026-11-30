/**
 * Member login: an access link sent by e-mail (single use) opens a browser session (cookie). Only hashes are stored.
 * The link proves the visitor owns the e-mail, so that session sees every subscription and order of that e-mail.
 * A session opened by the sign-up form itself is limited to the subscription just created (the e-mail was typed there,
 * not proven).
 */
import type postgres from 'postgres';
import { sql } from './db';
import { enviarEmail } from './email';
import { novoSegredo, hashSegredo } from './membros';
import { SITE_URL } from './site-url';

export const COOKIE_SESSAO = 'jokenpo_membro';
export const MINUTOS_DO_LINK = 15;
export const DIAS_DO_LINK_LONGO = 7;
export const DIAS_DA_SESSAO = 30;
/** Links per e-mail: at most one a minute and five an hour (stops the form from flooding an inbox). */
const LINKS_POR_HORA = 5;
const ESPERA_ENTRE_LINKS_MS = 60_000;

export type LoginMeta =
	| { kind: 'LINK_EMAIL'; customerId: string }
	| { kind: 'SIGNUP'; name: string; cpf: string; phone: string };

export type Sessao = { email: string; membroId: string | null };
export type CookieSessao = { valor: string; expira: Date };

export const emailValido = (email: string) => email.length <= 120 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
export const normalizarEmail = (bruto: unknown) => String(bruto ?? '').trim().toLowerCase();

/** URL that opens the confirmation page for a link token. */
export const urlDoLink = (token: string) => `${SITE_URL}/membros/entrar?t=${token}`;

/** E-mail body with an access link (`validade`: "15 minutos", "7 dias"). */
export const textoDoLink = (nome: string, link: string, validade: string) =>
	[
		`Olá, ${nome.split(' ')[0]}!`,
		`Use o link abaixo para acessar sua conta:\n${link}`,
		`Ele funciona uma única vez e expira em ${validade}.\nSe você não pediu este acesso, ignore este e-mail.`,
		'Jokenpo · Shopping New Way Center, loja 24 · Natal/RN · Seg a Sáb, 14h às 22h',
	].join('\n\n');

/** Creates an access link for an e-mail and returns its URL. Does not send anything. */
export async function criarLinkDeLogin(email: string, validadeMs: number, meta: LoginMeta | null = null): Promise<string> {
	const db = sql();
	const { segredo, hash } = novoSegredo();
	const metaJson = meta ? (db.json(meta as unknown as postgres.JSONValue) as unknown as string) : null;
	await db`
		INSERT INTO membro_login (token_hash, email, expira_em, meta)
		VALUES (${hash}, ${email}, ${new Date(Date.now() + validadeMs)}, ${metaJson})`;
	return urlDoLink(segredo);
}

async function canSendLink(email: string): Promise<boolean> {
	const [uso] = await sql()<{ ultima: Date | null; ultimaHora: number }[]>`
		SELECT max(criado_em) AS ultima, count(*) FILTER (WHERE criado_em > now() - interval '1 hour')::int AS "ultimaHora"
		FROM membro_login WHERE email = ${email}`;
	return uso.ultimaHora < LINKS_POR_HORA && (!uso.ultima || Date.now() - uso.ultima.getTime() >= ESPERA_ENTRE_LINKS_MS);
}

async function dispatchLoginEmail(email: string, firstName: string, meta: LoginMeta | null, longLink = false): Promise<boolean> {
	if (!(await canSendLink(email))) return false;
	const validityMs = longLink ? DIAS_DO_LINK_LONGO * 86_400_000 : MINUTOS_DO_LINK * 60_000;
	const link = await criarLinkDeLogin(email, validityMs, meta);
	try {
		await enviarEmail({
			para: email,
			assunto: 'Seu link para entrar na Jokenpo',
			texto: textoDoLink(firstName, link, longLink ? `${DIAS_DO_LINK_LONGO} dias` : `${MINUTOS_DO_LINK} minutos`),
			de: 'Jokenpo',
			responderPara: 'contato@jokenpo.cards',
		});
		return true;
	} catch (error) {
		console.error('[sessao] e-mail de acesso não saiu', error instanceof Error ? error.message : error);
		return false;
	}
}

/**
 * Sends the access link when the e-mail belongs to a subscription member or a PDV customer.
 * The caller answers the same way either way (no hint about which e-mails have an account).
 */
export async function pedirLinkDeLogin(email: string, longLink = false): Promise<boolean> {
	const db = sql();
	const [membro] = await db<{ nome: string }[]>`
		SELECT nome FROM membro WHERE email <> '' AND lower(email) = ${email} ORDER BY (status = 'ATIVA') DESC, criado_em DESC LIMIT 1`;
	let displayName = membro?.nome ?? null;
	if (!displayName) {
		const [customer] = await db<{ first_name: string }[]>`
			SELECT first_name FROM pdv_customer WHERE email IS NOT NULL AND lower(email) = ${email} LIMIT 1`;
		displayName = customer?.first_name ?? null;
	}
	if (!displayName) return false;
	return dispatchLoginEmail(email, displayName, null, longLink);
}

/**
 * Sends a verification magic link carrying a pending LINK_EMAIL or SIGNUP payload. `longLink`: valid for
 * DIAS_DO_LINK_LONGO days instead of minutes (sign-up at checkout: the buyer pays first and reads the e-mail later).
 */
export async function sendVerificationLink(email: string, firstName: string, meta: LoginMeta, longLink = false): Promise<boolean> {
	return dispatchLoginEmail(email, firstName, meta, longLink);
}

/** Uses a link: returns `{ email, meta }`, or null when unknown, expired or already used. Atomic (one winner). */
export async function consumirLink(token: string | null | undefined): Promise<{ email: string; meta: LoginMeta | null } | null> {
	if (!token || token.length > 64) return null;
	const [linha] = await sql()<{ email: string; meta: LoginMeta | null }[]>`
		UPDATE membro_login SET usado_em = now()
		WHERE token_hash = ${hashSegredo(token)} AND usado_em IS NULL AND expira_em > now()
		RETURNING email, meta`;
	return linha ? { email: linha.email, meta: linha.meta ?? null } : null;
}

/** Opens a session. `membroId` limits it to that subscription (used by the sign-up form). */
export async function abrirSessao(email: string, membroId: string | null = null): Promise<CookieSessao> {
	const { segredo, hash } = novoSegredo();
	const expira = new Date(Date.now() + DIAS_DA_SESSAO * 86_400_000);
	await sql()`INSERT INTO membro_sessao (token_hash, email, membro_id, expira_em) VALUES (${hash}, ${email}, ${membroId}, ${expira})`;
	return { valor: segredo, expira };
}

export async function sessaoDoCookie(valor: string | null | undefined): Promise<Sessao | null> {
	if (!valor || valor.length > 64) return null;
	const [linha] = await sql()<{ email: string; membro_id: string | null }[]>`
		SELECT email, membro_id FROM membro_sessao WHERE token_hash = ${hashSegredo(valor)} AND expira_em > now()`;
	return linha ? { email: linha.email, membroId: linha.membro_id } : null;
}

export async function encerrarSessao(valor: string | null | undefined) {
	if (valor && valor.length <= 64) await sql()`DELETE FROM membro_sessao WHERE token_hash = ${hashSegredo(valor)}`;
}

/** Cookie attributes: HttpOnly, SameSite=Lax (the link in the e-mail is a top-level navigation), Secure outside dev. */
export const opcoesDoCookie = (expira: Date) => ({ path: '/', httpOnly: true, sameSite: 'lax' as const, secure: import.meta.env.PROD, expires: expira });

/**
 * Daily cleanup: expired links and sessions, sessions and saved contacts of e-mails that no longer belong to any account,
 * and order links to e-mails that never became an account (LGPD).
 */
export async function faxinaDeAcesso() {
	const db = sql();
	await db`DELETE FROM membro_login WHERE expira_em < now() - interval '1 day'`;
	await db`
		DELETE FROM membro_sessao s WHERE expira_em < now()
			OR (membro_id IS NULL
				AND NOT EXISTS (SELECT 1 FROM membro m WHERE m.email <> '' AND lower(m.email) = s.email)
				AND NOT EXISTS (SELECT 1 FROM pdv_customer c WHERE c.email IS NOT NULL AND lower(c.email) = s.email))`;
	await db`
		DELETE FROM conta_contato c
		WHERE NOT EXISTS (SELECT 1 FROM membro m WHERE m.email <> '' AND lower(m.email) = c.email)
			AND NOT EXISTS (SELECT 1 FROM pdv_customer p WHERE p.email IS NOT NULL AND lower(p.email) = c.email)`;
	// Account asked for at checkout but never activated: the order stops pointing at that e-mail once the link expired
	await db`
		UPDATE pdv_pedido p SET conta_email = NULL
		WHERE p.conta_email IS NOT NULL AND p.criado_em < now() - make_interval(days => ${DIAS_DO_LINK_LONGO + 1})
			AND NOT EXISTS (SELECT 1 FROM membro m WHERE m.email <> '' AND lower(m.email) = p.conta_email)
			AND NOT EXISTS (SELECT 1 FROM pdv_customer c WHERE c.email IS NOT NULL AND lower(c.email) = p.conta_email)`;
}
