-- Admin console: runtime configuration overrides and an audit trail.
--
-- Settings resolve as:  database override  >  environment variable  >  default
--
-- Only overrides live here. An empty table means "behave exactly as the
-- environment says", so a site that has never been touched via the console
-- behaves identically to one deployed before the console existed.

CREATE TABLE IF NOT EXISTS platform_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  updated_by VARCHAR(255)
);

-- Every administrative action is recorded. This is the only record of who
-- changed a price, revoked a key or restarted a service, and it must survive
-- the thing it describes - so it is append-only and never updated.
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  actor VARCHAR(255),
  action VARCHAR(100) NOT NULL,
  target VARCHAR(255),
  -- Secret values are redacted before they reach this table.
  detail JSONB DEFAULT '{}',
  success BOOLEAN NOT NULL DEFAULT true,
  error TEXT,
  source_ip VARCHAR(64)
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_at ON admin_audit_log(at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_action ON admin_audit_log(action, at DESC);
