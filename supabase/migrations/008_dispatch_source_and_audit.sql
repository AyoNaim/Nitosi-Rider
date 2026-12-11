-- Migration 008: Dispatch source auditability, admin attribution, and active pending offer uniqueness

ALTER TABLE delivery_offers
  ADD COLUMN IF NOT EXISTS dispatch_source TEXT NOT NULL DEFAULT 'AUTO_WAVE';

ALTER TABLE delivery_offers
  ADD COLUMN IF NOT EXISTS dispatched_by_admin_id TEXT;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_delivery_offers_dispatch_source'
  ) THEN
    ALTER TABLE delivery_offers
      ADD CONSTRAINT chk_delivery_offers_dispatch_source
      CHECK (dispatch_source IN ('AUTO_WAVE', 'MANUAL_ADMIN', 'EMERGENCY_RESCUE', 'RECOVERY_RETRY'));
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_delivery_offers_dispatched_by_admin'
  ) THEN
    ALTER TABLE delivery_offers
      ADD CONSTRAINT fk_delivery_offers_dispatched_by_admin
      FOREIGN KEY (dispatched_by_admin_id) REFERENCES users(id) ON DELETE SET NULL;
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Cancel any historical duplicate active PENDING offers for the same (order_id, rider_id) keeping the newest
WITH ranked_pending AS (
  SELECT id,
         ROW_NUMBER() OVER (PARTITION BY order_id, rider_id ORDER BY created_at DESC, id DESC) AS rn
  FROM delivery_offers
  WHERE status = 'PENDING'
)
UPDATE delivery_offers
SET status = 'CANCELLED',
    responded_at = COALESCE(responded_at, NOW())
WHERE id IN (SELECT id FROM ranked_pending WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_offers_one_pending_per_order_rider
  ON delivery_offers (order_id, rider_id)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_delivery_offers_dispatch_source
  ON delivery_offers (dispatch_source, status, created_at DESC);
