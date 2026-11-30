ALTER TABLE pdv_pedido ADD COLUMN IF NOT EXISTS coupon_bp integer CHECK (coupon_bp BETWEEN 1 AND 9999);

CREATE TABLE IF NOT EXISTS site_coupon_redemption (
  code text NOT NULL,
  customer_hash text NOT NULL,
  order_id uuid UNIQUE,
  member_id uuid UNIQUE,
  redeemed_at timestamptz,
  discount_bp integer NOT NULL CHECK (discount_bp BETWEEN 1 AND 9999),
  PRIMARY KEY (code, customer_hash),
  CHECK (num_nonnulls(order_id, member_id) = 1)
);

ALTER TABLE membro ADD COLUMN IF NOT EXISTS initial_coupon_bp integer CHECK (initial_coupon_bp BETWEEN 1 AND 9999);
ALTER TABLE membro ADD COLUMN IF NOT EXISTS initial_card_pending boolean NOT NULL DEFAULT false;
ALTER TABLE membro ADD COLUMN IF NOT EXISTS renewable_from timestamptz;
