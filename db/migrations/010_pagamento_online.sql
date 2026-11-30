-- Pagamento online (Mercado Pago) dos pedidos e assinaturas de membro (docs/plano-api-pdv.md, "Pagamento online").

-- Quanto cobrar no Pix pelo site (vem do PDV com o pedido esperando pagamento). null = não oferece pagar online.
ALTER TABLE pdv_pedido ADD COLUMN IF NOT EXISTS total_pix_centavos integer;

-- Planos de assinatura à venda, como o PDV mandou (lista de PlanoFoto). null = o PDV ainda não mandou.
ALTER TABLE pdv_sync ADD COLUMN IF NOT EXISTS planos jsonb;

-- Membros que assinaram pelo site. O PDV guarda o cliente, os ciclos e o uso; aqui fica só o necessário para cobrar
-- (cartão recorrente ou Pix mensal), avisar e cancelar. Status: PENDENTE (sem nenhum pagamento), ATIVA, CANCELADA.
CREATE TABLE IF NOT EXISTS membro (
	id            uuid PRIMARY KEY,
	nivel         integer NOT NULL,
	forma         text NOT NULL CHECK (forma IN ('CARTAO', 'PIX')),
	status        text NOT NULL DEFAULT 'PENDENTE' CHECK (status IN ('PENDENTE', 'ATIVA', 'CANCELADA')),
	nome          text NOT NULL,
	cpf           text NOT NULL,
	email         text NOT NULL,
	telefone      text NOT NULL,
	token_hash    text NOT NULL,             -- sha256 do segredo do link "minha assinatura" (o segredo só vai no e-mail)
	mp_assinatura text UNIQUE,               -- id da assinatura (preapproval) no Mercado Pago, quando é cartão
	mp_link       text,                      -- checkout do Mercado Pago para cadastrar o cartão (assinatura pendente)
	pago_ate      timestamptz,               -- até quando já pagou pelo site (cada mensalidade soma 1 mês)
	lembrete_em   timestamptz,               -- último lembrete de Pix mandado
	criado_em     timestamptz NOT NULL DEFAULT now(),
	atualizado_em timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS membro_cpf ON membro (cpf);
CREATE INDEX IF NOT EXISTS membro_cobranca ON membro (forma, status, pago_ate);

-- Eventos de assinatura não são de pedido
ALTER TABLE pdv_evento ALTER COLUMN pedido_id DROP NOT NULL;
ALTER TABLE pdv_evento ADD COLUMN IF NOT EXISTS membro_id uuid REFERENCES membro (id);

-- Cada cobrança no Mercado Pago: Pix de pedido, Pix de mensalidade ou mensalidade no cartão.
-- Status: PENDENTE (Pix gerado), APROVADO, EXPIRADO, ESTORNAR (a loja recusou: devolver), ESTORNADO.
CREATE TABLE IF NOT EXISTS mp_pagamento (
	id              uuid PRIMARY KEY,
	tipo            text NOT NULL CHECK (tipo IN ('PEDIDO', 'ASSINATURA')),
	pedido_id       uuid REFERENCES pdv_pedido (id),
	membro_id       uuid REFERENCES membro (id),
	mp_order_id     text UNIQUE,             -- Pix (Orders API)
	mp_pagamento_id text UNIQUE,             -- id do pagamento (idempotência e o que vai para o PDV)
	valor_centavos  integer NOT NULL CHECK (valor_centavos > 0),
	metodo          text NOT NULL CHECK (metodo IN ('PIX', 'CREDITO')),
	status          text NOT NULL CHECK (status IN ('PENDENTE', 'APROVADO', 'EXPIRADO', 'ESTORNAR', 'ESTORNADO')),
	qr_code         text,
	qr_code_base64  text,
	ticket_url      text,
	expira_em       timestamptz,
	aprovado_em     timestamptz,
	motivo          text,                    -- por que a loja recusou / erro do estorno
	evento_id       bigint,
	consultado_em   timestamptz,             -- última consulta ao Mercado Pago (o status do pedido também consulta)
	criado_em       timestamptz NOT NULL DEFAULT now(),
	atualizado_em   timestamptz NOT NULL DEFAULT now(),
	CHECK ((tipo = 'PEDIDO') = (pedido_id IS NOT NULL) AND (tipo = 'ASSINATURA') = (membro_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS mp_pagamento_pedido ON mp_pagamento (pedido_id, status);
CREATE INDEX IF NOT EXISTS mp_pagamento_membro ON mp_pagamento (membro_id, status);
CREATE INDEX IF NOT EXISTS mp_pagamento_status ON mp_pagamento (status, expira_em);
