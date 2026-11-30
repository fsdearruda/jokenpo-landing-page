-- Plan change from the member's account page (docs/plano-api-pdv.md, "Assinatura").
-- nivel_pendente: the plan the member is moving to. troca_imediata = upgrade paid now (the store PC starts the new cycle
-- at the payment, contract 5); false = downgrade at the next renewal. Both apply when a payment of that plan's price is
-- approved, then clear.
ALTER TABLE membro ADD COLUMN IF NOT EXISTS nivel_pendente integer;
ALTER TABLE membro ADD COLUMN IF NOT EXISTS troca_imediata boolean NOT NULL DEFAULT false;
