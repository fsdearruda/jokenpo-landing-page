ALTER TABLE pdv_sync ADD COLUMN IF NOT EXISTS site_coupons jsonb NOT NULL DEFAULT '[]'::jsonb;
