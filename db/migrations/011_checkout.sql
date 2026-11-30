-- Pay-first checkout (docs/plano-api-pdv.md, "Checkout"): the order is created waiting for payment
-- (status AGUARDANDO_PAGAMENTO, no event for the store PC yet) and goes to the PDV only once Mercado Pago approves.

-- Contact email (Mercado Pago requires the payer's email; masked by the daily cleanup like the other contact data)
ALTER TABLE pdv_pedido ADD COLUMN IF NOT EXISTS email_contato text;

-- Card and debit card (and Mercado Pago balance, recorded as DEBITO) besides Pix
ALTER TABLE mp_pagamento DROP CONSTRAINT IF EXISTS mp_pagamento_metodo_check;
ALTER TABLE mp_pagamento ADD CONSTRAINT mp_pagamento_metodo_check CHECK (metodo IN ('PIX', 'CREDITO', 'DEBITO'));
-- Installments chosen on a credit card (null = not a card)
ALTER TABLE mp_pagamento ADD COLUMN IF NOT EXISTS parcelas integer;

CREATE INDEX IF NOT EXISTS pdv_pedido_aguardando_pagamento ON pdv_pedido (criado_em) WHERE status = 'AGUARDANDO_PAGAMENTO';
