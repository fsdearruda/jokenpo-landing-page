-- Member login by e-mail link and the "my subscription" overview (docs/plano-api-pdv.md, "Conta do membro").

-- The old per-member link secret is gone: access is now a login (below). Kept nullable, no longer written.
ALTER TABLE membro ALTER COLUMN token_hash DROP NOT NULL;

-- What the store PC last reported as left in the running cycle (contract field saldosAssinaturas) and when
ALTER TABLE membro ADD COLUMN IF NOT EXISTS saldo jsonb;
ALTER TABLE membro ADD COLUMN IF NOT EXISTS saldo_em timestamptz;

-- Access links sent by e-mail: single use, only the hash is stored
CREATE TABLE IF NOT EXISTS membro_login (
	token_hash text PRIMARY KEY,
	email      text NOT NULL,
	criado_em  timestamptz NOT NULL DEFAULT now(),
	expira_em  timestamptz NOT NULL,
	usado_em   timestamptz
);
CREATE INDEX IF NOT EXISTS membro_login_email ON membro_login (email, criado_em);

-- Browser sessions (cookie): only the hash is stored. membro_id set = session opened by the sign-up form itself,
-- limited to that one member (the e-mail was typed there, not yet proven).
CREATE TABLE IF NOT EXISTS membro_sessao (
	token_hash text PRIMARY KEY,
	email      text NOT NULL,
	membro_id  uuid REFERENCES membro (id) ON DELETE CASCADE,
	criado_em  timestamptz NOT NULL DEFAULT now(),
	expira_em  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS membro_sessao_expira ON membro_sessao (expira_em);

-- Orders placed with a member's e-mail show up on the overview
ALTER TABLE pdv_pedido ADD COLUMN IF NOT EXISTS membro_id uuid REFERENCES membro (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS pdv_pedido_membro ON pdv_pedido (membro_id, criado_em DESC) WHERE membro_id IS NOT NULL;
