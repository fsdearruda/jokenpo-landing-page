-- Contact of a store account, so a signed-in customer does not type it again at checkout (docs/plano-api-pdv.md,
-- "Conta do membro"). Filled from the account sign-up and from each purchase made signed in; a member's comes from the
-- subscription. Removed by the daily cleanup when the e-mail no longer has an account (LGPD).
CREATE TABLE IF NOT EXISTS conta_contato (
	email         text PRIMARY KEY,
	nome          text NOT NULL,
	telefone      text NOT NULL,
	atualizado_em timestamptz NOT NULL DEFAULT now()
);
