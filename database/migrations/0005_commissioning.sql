-- Commissioning progress for a property.
--
-- Provisioning is not a single moment. Creating the records takes ninety
-- seconds; getting a property actually taking money takes weeks - hardware
-- has to arrive, be racked, wired and verified. A form that ends in "Finish"
-- implies otherwise, and whoever picks the job up three weeks later has no
-- idea what was done.
--
-- Only MANUAL steps are stored here. Anything the system can observe for
-- itself - controllers reporting in, relay maps verified, readiness checks
-- passing - is derived at read time, so this table cannot drift from reality.

CREATE TABLE IF NOT EXISTS site_commissioning (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  step_key VARCHAR(60) NOT NULL,
  completed BOOLEAN NOT NULL DEFAULT false,
  completed_at TIMESTAMP WITH TIME ZONE,
  completed_by VARCHAR(255),
  note TEXT,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, step_key)
);

CREATE INDEX IF NOT EXISTS idx_commissioning_property ON site_commissioning(property_id);

COMMENT ON TABLE site_commissioning IS
  'Manual commissioning steps per property. Observable steps are derived, not stored.';
