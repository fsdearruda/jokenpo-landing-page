-- Orders on the account overview ("Minha conta") for store accounts, not only subscription members.
-- conta_email: the account e-mail an order belongs to (the order's e-mail had an account, or the buyer asked for one
-- at checkout). Kept after the contact is masked (LGPD, one day after the order closes); cleared by the daily
-- cleanup when that e-mail never became an account.
ALTER TABLE pdv_pedido ADD COLUMN IF NOT EXISTS conta_email text;
CREATE INDEX IF NOT EXISTS pdv_pedido_conta_email ON pdv_pedido (conta_email, criado_em DESC) WHERE conta_email IS NOT NULL;

-- Orders not masked yet whose e-mail already has an account
UPDATE pdv_pedido p SET conta_email = lower(p.email_contato)
WHERE p.conta_email IS NULL AND p.email_contato IS NOT NULL AND p.email_contato <> ''
	AND (EXISTS (SELECT 1 FROM pdv_customer c WHERE c.email IS NOT NULL AND lower(c.email) = lower(p.email_contato))
		OR EXISTS (SELECT 1 FROM membro m WHERE m.email <> '' AND lower(m.email) = lower(p.email_contato)));
