/**
 * Customer identification, email verification/linking, and full signup synced with the store PDV.
 */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { sql } from './db';
import { cpfValido } from './membros';
import { hashCpf } from './pdv/sync';
import { PdvError } from './pdv/types';
import { emailValido, normalizarEmail, pedirLinkDeLogin, sendVerificationLink, type LoginMeta, type Sessao } from './sessao-membro';

export type CustomerSessionInfo = { id: string; firstName: string; email: string };

export type IdentifyCpfResult =
	| { status: 'LINK_SENT'; maskedEmail: string }
	| { status: 'NEEDS_EMAIL'; firstName: string; hasPhone: boolean }
	| { status: 'NEW_CUSTOMER' };

/** Mask an email address for safe UI feedback (e.g., `maria@gmail.com` -> `m***@g***.com`). */
export function maskEmail(email: string): string {
	const [local, domain] = email.split('@');
	if (!local || !domain) return '***';
	const maskedLocal = `${local[0]}***`;
	const dot = domain.indexOf('.');
	if (dot <= 0) return `${maskedLocal}@${domain[0]}***`;
	return `${maskedLocal}@${domain[0]}***${domain.slice(dot)}`;
}

function cleanCpfOrThrow(raw: unknown): string {
	const cpf = String(raw ?? '').replace(/\D/g, '');
	if (!cpfValido(cpf)) throw new PdvError('DADOS_INVALIDOS', 'Informe um CPF válido com 11 dígitos.', 400);
	return cpf;
}

function cleanPhoneOrThrow(raw: unknown): string {
	let phone = String(raw ?? '').replace(/\D/g, '');
	if (phone.length >= 12 && phone.startsWith('55')) phone = phone.slice(2);
	if (!/^[1-9]{2}9?\d{8}$/.test(phone)) throw new PdvError('DADOS_INVALIDOS', 'Informe um celular válido com DDD.', 400);
	return phone;
}

/**
 * Look up a customer by CPF across PDV customers and site subscriptions.
 * Existing customers with email receive a magic link immediately; PDV customers without email
 * proceed to email completion; unknown CPFs proceed to full registration.
 */
export async function identifyByCpf(rawCpf: unknown): Promise<IdentifyCpfResult> {
	const cpf = cleanCpfOrThrow(rawCpf);
	const db = sql();
	const [pdvCustomer] = await db<{ id: string; first_name: string; email: string | null; has_phone: boolean }[]>`
		SELECT id, first_name, email, has_phone FROM pdv_customer WHERE cpf_hash = ${hashCpf(cpf)} LIMIT 1`;
	const [member] = await db<{ nome: string; email: string }[]>`
		SELECT nome, email FROM membro WHERE cpf = ${cpf} ORDER BY (status = 'ATIVA') DESC, criado_em DESC LIMIT 1`;

	const email = pdvCustomer?.email?.trim().toLowerCase() || (member?.email?.trim().toLowerCase() || null);
	if (email) {
		await pedirLinkDeLogin(email);
		return { status: 'LINK_SENT', maskedEmail: maskEmail(email) };
	}
	if (pdvCustomer) {
		return { status: 'NEEDS_EMAIL', firstName: pdvCustomer.first_name, hasPhone: pdvCustomer.has_phone };
	}
	return { status: 'NEW_CUSTOMER' };
}

/**
 * Start email linking for an existing PDV customer whose record has no email yet.
 * When the PDV record has a phone number, verifies the last 4 digits before emailing the magic link.
 */
export async function requestEmailCompletion(input: { cpf: unknown; email: unknown; phoneLast4?: unknown }): Promise<void> {
	const cpf = cleanCpfOrThrow(input.cpf);
	const email = normalizarEmail(input.email);
	if (!emailValido(email)) throw new PdvError('DADOS_INVALIDOS', 'Informe um e-mail válido.', 400);

	const db = sql();
	const [customer] = await db<{ id: string; first_name: string; email: string | null; phone_last4: string | null; has_phone: boolean }[]>`
		SELECT id, first_name, email, phone_last4, has_phone FROM pdv_customer WHERE cpf_hash = ${hashCpf(cpf)} LIMIT 1`;
	if (!customer) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'CPF não encontrado no cadastro da loja.', 404);
	if (customer.email) {
		throw new PdvError('STATUS_INVALIDO', 'Este cadastro já tem um e-mail vinculado. Entre direto com seu CPF.', 409);
	}
	if (customer.has_phone) {
		const last4 = String(input.phoneLast4 ?? '').replace(/\D/g, '');
		if (last4.length !== 4 || last4 !== customer.phone_last4) {
			throw new PdvError('DADOS_INVALIDOS', 'Os últimos 4 dígitos do celular não conferem com o cadastro da loja.', 400);
		}
	}
	const [emailInUse] = await db<{ id: string }[]>`
		SELECT id FROM pdv_customer WHERE email IS NOT NULL AND lower(email) = ${email} AND id <> ${customer.id} LIMIT 1`;
	if (emailInUse) {
		throw new PdvError('DADOS_INVALIDOS', 'Este e-mail já está vinculado a outro cadastro.', 409);
	}
	await sendVerificationLink(email, customer.first_name, { kind: 'LINK_EMAIL', customerId: customer.id });
}

/** Start full registration for a visitor whose CPF does not exist in the store PDV yet. True when the link went out. */
export async function requestCustomerSignup(
	input: { nome: unknown; cpf: unknown; email: unknown; telefone: unknown },
	options: { longLink?: boolean } = {},
): Promise<boolean> {
	const name = String(input.nome ?? '').trim().replace(/\s+/g, ' ');
	if (name.length < 2 || name.length > 80) throw new PdvError('DADOS_INVALIDOS', 'Informe seu nome completo.', 400);
	const cpf = cleanCpfOrThrow(input.cpf);
	const email = normalizarEmail(input.email);
	if (!emailValido(email)) throw new PdvError('DADOS_INVALIDOS', 'Informe um e-mail válido.', 400);
	const phone = cleanPhoneOrThrow(input.telefone);

	const db = sql();
	const cpfHash = hashCpf(cpf);
	const [existingCustomer] = await db<{ id: string }[]>`
		SELECT id FROM pdv_customer WHERE cpf_hash = ${cpfHash} OR (email IS NOT NULL AND lower(email) = ${email}) LIMIT 1`;
	const [existingMember] = await db<{ id: string }[]>`
		SELECT id FROM membro WHERE cpf = ${cpf} OR (email <> '' AND lower(email) = ${email}) LIMIT 1`;
	if (existingCustomer || existingMember) {
		throw new PdvError('STATUS_INVALIDO', 'Já existe um cadastro com este CPF ou e-mail. Volte e entre normalmente.', 409);
	}

	return sendVerificationLink(email, name.split(' ')[0], { kind: 'SIGNUP', name, cpf, phone }, options.longLink);
}

/** Checks the CPF typed for the account opt-in at checkout, before the order exists. Throws DADOS_INVALIDOS. */
export const checkCheckoutCpf = (raw: unknown) => cleanCpfOrThrow(raw);

export type CheckoutAccountResult = 'LINK_ENVIADO' | 'CONTA_EXISTENTE' | 'FALHOU';

/**
 * Account opt-in at checkout, after the order was created: e-mails the activation link (valid for days). When the CPF
 * or e-mail already has an account, e-mails a login link instead (only if the e-mail is the account's). Never throws:
 * the purchase goes on whatever happens here.
 */
export async function requestAccountAtCheckout(input: { nome: string; cpf: string; email: string; telefone: string }): Promise<CheckoutAccountResult> {
	try {
		return (await requestCustomerSignup(input, { longLink: true })) ? 'LINK_ENVIADO' : 'FALHOU';
	} catch (error) {
		if (error instanceof PdvError && error.code === 'STATUS_INVALIDO') {
			await pedirLinkDeLogin(normalizarEmail(input.email), true).catch(() => false);
			return 'CONTA_EXISTENTE';
		}
		console.error('[checkout] account opt-in failed', error instanceof Error ? error.message : error);
		return 'FALHOU';
	}
}

/**
 * Persist verified customer email linking or full signup once the magic link is confirmed,
 * and enqueue the corresponding sync event for the store PDV.
 */
export async function applyVerifiedLoginMeta(email: string, meta: LoginMeta | null): Promise<void> {
	if (!meta) return;
	const db = sql();
	await db.begin(async (tx) => {
		const json = (v: unknown) => tx.json(v as postgres.JSONValue) as unknown as string;
		if (meta.kind === 'LINK_EMAIL') {
			const updated = await tx<{ id: string }[]>`
				UPDATE pdv_customer SET email = ${email}, updated_at = now()
				WHERE id = ${meta.customerId} AND email IS NULL
				RETURNING id`;
			if (updated.length) {
				await tx`
					INSERT INTO pdv_evento (tipo, payload)
					VALUES ('CLIENTE_EMAIL_ADICIONADO', ${json({ customerId: meta.customerId, email })})`;
			}
			return;
		}
		if (meta.kind === 'SIGNUP') {
			const cpfHash = hashCpf(meta.cpf);
			const firstName = meta.name.trim().split(/\s+/)[0] || 'Cliente';
			await tx`
				INSERT INTO pdv_customer (id, cpf_hash, first_name, email, phone_last4, has_phone)
				VALUES (${`site-${randomUUID()}`}, ${cpfHash}, ${firstName}, ${email}, ${meta.phone.slice(-4)}, true)
				ON CONFLICT (cpf_hash) DO UPDATE SET
					email = COALESCE(pdv_customer.email, excluded.email),
					updated_at = now()`;
			await tx`
				INSERT INTO pdv_evento (tipo, payload)
				VALUES ('CLIENTE_CADASTRADO', ${json({ name: meta.name, cpf: meta.cpf, email, phone: meta.phone })})`;
			await saveAccountContact(email, { nome: meta.name, telefone: meta.phone }, tx);
		}
	});
}

export type AccountContact = { nome: string; telefone: string };

/** Phone for display only: `(84) •••••-0000`. */
export const maskPhone = (telefone: string) => (telefone.length >= 10 ? `(${telefone.slice(0, 2)}) •••••-${telefone.slice(-4)}` : '');

/**
 * Contact of a signed-in account, for checkout without typing it (016): the one saved for the account (sign-up, last
 * purchase), otherwise the latest subscription's. Null when the site has neither.
 */
export async function accountContact(email: string): Promise<AccountContact | null> {
	const db = sql();
	const [saved] = await db<AccountContact[]>`SELECT nome, telefone FROM conta_contato WHERE email = ${email}`;
	if (saved) return saved;
	const [member] = await db<AccountContact[]>`
		SELECT nome, telefone FROM membro WHERE email <> '' AND lower(email) = ${email} ORDER BY (status = 'ATIVA') DESC, criado_em DESC LIMIT 1`;
	return member ?? null;
}

/**
 * Signed in, a form posted without the contact (one-tap checkout): fills name and phone from the account and always uses
 * the account e-mail. Changes `body` in place.
 */
export async function fillSignedInContact(body: unknown, email: string) {
	if (!body || typeof body !== 'object') return;
	const b = body as Record<string, unknown>;
	b.email = email;
	if (String(b.nome ?? '').trim() && String(b.telefone ?? '').trim()) return;
	const saved = await accountContact(email);
	if (!saved) return;
	if (!String(b.nome ?? '').trim()) b.nome = saved.nome;
	if (!String(b.telefone ?? '').trim()) b.telefone = saved.telefone;
}

/** Keeps the contact last used by a signed-in account (only digits in the phone). */
export async function saveAccountContact(email: string, contact: AccountContact, db: postgres.Sql | postgres.TransactionSql = sql()) {
	const telefone = contact.telefone.replace(/\D/g, '');
	const nome = contact.nome.trim().replace(/\s+/g, ' ');
	if (!nome || telefone.length < 10) return;
	await db`
		INSERT INTO conta_contato (email, nome, telefone) VALUES (${email}, ${nome}, ${telefone})
		ON CONFLICT (email) DO UPDATE SET nome = excluded.nome, telefone = excluded.telefone, atualizado_em = now()`;
}

/** Return the synced PDV customer for a verified email session (null for limited sign-up sessions). */
export async function customerFromSession(session: Sessao): Promise<CustomerSessionInfo | null> {
	if (session.membroId) return null;
	const [row] = await sql()<{ id: string; first_name: string; email: string }[]>`
		SELECT id, first_name, email FROM pdv_customer
		WHERE email IS NOT NULL AND lower(email) = ${session.email}
		LIMIT 1`;
	return row ? { id: row.id, firstName: row.first_name, email: row.email } : null;
}

export type SignedInSubscriber = { email: string; firstName: string };

/** The visitor behind a full (e-mail verified) session; null without a session or for a limited sign-up session. */
export async function signedInSubscriber(session: Sessao | null): Promise<SignedInSubscriber | null> {
	if (!session || session.membroId) return null;
	const customer = await customerFromSession(session);
	if (customer) return { email: session.email, firstName: customer.firstName };
	const [member] = await sql()<{ nome: string }[]>`
		SELECT nome FROM membro WHERE email <> '' AND lower(email) = ${session.email} ORDER BY criado_em DESC LIMIT 1`;
	return { email: session.email, firstName: (member?.nome ?? '').trim().split(/\s+/)[0] ?? '' };
}

/**
 * A signed-in visitor subscribes with the CPF of their own store account, so the PDV links the subscription to it.
 * True when the e-mail has no store account yet (nothing to conflict with).
 */
export async function cpfMatchesAccount(email: string, cpf: string): Promise<boolean> {
	const [row] = await sql()<{ cpf_hash: string }[]>`
		SELECT cpf_hash FROM pdv_customer WHERE email IS NOT NULL AND lower(email) = ${email} LIMIT 1`;
	return !row || row.cpf_hash === hashCpf(cpf);
}
