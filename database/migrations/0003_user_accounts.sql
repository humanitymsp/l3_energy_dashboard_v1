-- Local user accounts, sessions and invitations.
--
-- Replaces the shared-API-key model. Until now every privileged action was
-- authorised by one secret with no identity behind it, so the audit log could
-- record *what* happened but never *who* did it.
--
-- The existing users table was shaped for AWS Cognito (cognito_sub NOT NULL),
-- which cannot be satisfied by a self-hosted deployment. It is relaxed rather
-- than dropped so any existing rows survive.

-- Cognito is no longer the identity provider; keep the column for a future
-- SSO option but stop requiring it.
ALTER TABLE users ALTER COLUMN cognito_sub DROP NOT NULL;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash TEXT,
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active',
  -- Set on invite acceptance and admin resets, forcing a change at next login.
  ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS failed_login_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(255),
  ADD COLUMN IF NOT EXISTS phone VARCHAR(50);

-- Roles:
--   admin   - everything, including user management and platform settings
--   manager - day-to-day operations on permitted properties
--   viewer  - read only
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'manager', 'viewer'));

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
ALTER TABLE users ADD CONSTRAINT users_status_check
  CHECK (status IN ('active', 'suspended', 'invited'));

-- Email is the login identifier; compare case-insensitively.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));

-- Opaque server-side sessions rather than JWTs: a self-hosted operator must be
-- able to revoke access immediately (suspend a user, rotate after an incident),
-- and a stateless token cannot be withdrawn before it expires.
CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Only the SHA-256 of the token is stored. A leaked database backup must not
  -- hand over live sessions.
  token_hash VARCHAR(64) UNIQUE NOT NULL,
  issued_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  last_seen_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMP WITH TIME ZONE,
  user_agent TEXT,
  ip VARCHAR(64)
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON user_sessions(expires_at);

-- Invitations. The token is single-use and hashed, same reasoning as sessions.
CREATE TABLE IF NOT EXISTS user_invites (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  email VARCHAR(255) NOT NULL,
  token_hash VARCHAR(64) UNIQUE NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'viewer',
  properties_access UUID[],
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  invited_by VARCHAR(255),
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  accepted_at TIMESTAMP WITH TIME ZONE,
  revoked_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invites_email ON user_invites (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_invites_open ON user_invites(expires_at)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
