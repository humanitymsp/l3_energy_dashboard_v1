-- Baseline marker.
--
-- Everything in database/schema.sql up to and including the laundry, payments
-- and fleet tables is considered "migration 0001". A brand-new site gets it
-- from schema.sql at database creation; this file exists so the ledger has a
-- starting point and `migrate:status` is meaningful from day one.
--
-- Deliberately idempotent and almost empty: it must be safe to run against a
-- database that already has the full schema.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'laundry_machines'
  ) THEN
    RAISE EXCEPTION
      'Baseline schema is missing. Create the database from database/schema.sql first.';
  END IF;
END $$;
