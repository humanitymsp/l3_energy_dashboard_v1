-- Demo/production mode.
--
-- A single flag on properties is the anchor for everything demo-related.
-- Every other demo row reaches a property (directly via property_id, or via
-- machine_id for two laundry tables), so "purge the demo data" becomes a
-- precisely bounded operation instead of a guess.
--
-- Deliberately a column rather than an ID-prefix convention: a prefix is a
-- string comparison that a typo can defeat, and this flag gates deletes of
-- payment records.

ALTER TABLE properties
  ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT false;

-- Partial index: the demo set is small and queried on every purge and on the
-- banner check that runs with each page load.
CREATE INDEX IF NOT EXISTS idx_properties_demo ON properties(is_demo) WHERE is_demo;

COMMENT ON COLUMN properties.is_demo IS
  'Sample data. Everything belonging to a demo property is removed when the site is switched to production mode.';
