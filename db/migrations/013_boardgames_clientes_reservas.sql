-- Boardgames catalog with live store status, PDV customer directory for login, and table/boardgame reservations.

CREATE TABLE IF NOT EXISTS pdv_boardgame (
	id              text PRIMARY KEY,
	slug            text UNIQUE NOT NULL,
	name            text NOT NULL,
	category        text NOT NULL CHECK (category IN ('leves', 'medios', 'grandes')),
	players         text NOT NULL,
	tag             text NOT NULL,
	publisher       text NOT NULL,
	image_url       text,
	status          text NOT NULL DEFAULT 'DISPONIVEL' CHECK (status IN ('DISPONIVEL', 'EM_USO', 'RESERVADO', 'MANUTENCAO')),
	visible_on_site boolean NOT NULL DEFAULT true,
	sort_order      integer NOT NULL DEFAULT 0,
	updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pdv_boardgame_visible ON pdv_boardgame (visible_on_site, sort_order, name);

CREATE TABLE IF NOT EXISTS pdv_table (
	id         text PRIMARY KEY,
	name       text NOT NULL,
	capacity   integer NOT NULL CHECK (capacity >= 1),
	active     boolean NOT NULL DEFAULT true,
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pdv_customer (
	id          text PRIMARY KEY,
	cpf_hash    text UNIQUE NOT NULL,
	first_name  text NOT NULL,
	email       text,
	phone_last4 text,
	has_phone   boolean NOT NULL DEFAULT false,
	updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pdv_customer_email ON pdv_customer (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS site_reservation (
	id             uuid PRIMARY KEY,
	email          text NOT NULL,
	table_id       text,
	table_name     text,
	boardgame_id   text,
	boardgame_name text,
	status         text NOT NULL DEFAULT 'PENDENTE' CHECK (status IN ('PENDENTE', 'CONFIRMADA', 'EM_USO', 'CONCLUIDA', 'CANCELADA', 'RECUSADA')),
	starts_at      timestamptz NOT NULL,
	ends_at        timestamptz NOT NULL,
	people         integer NOT NULL DEFAULT 2 CHECK (people >= 1 AND people <= 20),
	notes          text,
	reason         text,
	evento_id      bigint,
	created_at     timestamptz NOT NULL DEFAULT now(),
	updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_reservation_email ON site_reservation (lower(email), starts_at DESC);

-- Optional pending action verified when a magic link is consumed (e.g. LINK_EMAIL or SIGNUP)
ALTER TABLE membro_login ADD COLUMN IF NOT EXISTS meta jsonb;
