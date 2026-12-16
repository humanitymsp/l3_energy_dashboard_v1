// Authentication client.
//
// The session lives in an httpOnly cookie, so there is no token for this code
// to hold or leak - every request simply sends credentials. That is why each
// call uses `credentials: 'include'`.
const API_ROOT = (import.meta.env.VITE_API_ENDPOINT || '').replace(/\/+$/, '');
const BASE = `${API_ROOT}/api/auth`;

export type Role = 'admin' | 'manager' | 'viewer';

export interface AuthUser {
  id: string;
  email: string;
  first_name?: string;
  last_name?: string;
  role: Role;
  status: 'active' | 'suspended' | 'invited';
  properties_access?: string[];
  must_change_password: boolean;
  last_login_at?: string;
  created_at: string;
}

export interface SessionInfo {
  id: string;
  issued_at: string;
  last_seen_at: string;
  expires_at: string;
  user_agent?: string;
  ip?: string;
}

export interface InviteRecord {
  id: string;
  email: string;
  role: Role;
  first_name?: string;
  last_name?: string;
  invited_by?: string;
  expires_at: string;
  accepted_at?: string;
  revoked_at?: string;
  created_at: string;
  pending: boolean;
}

export class AuthApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};

  if (!response.ok) {
    throw new AuthApiError(
      parsed.error || `${method} ${path} failed`,
      parsed.code,
      response.status
    );
  }
  return parsed as T;
}

export const authApi = {
  /** Public: whether the very first administrator still needs creating. */
  status: () => request<{ needsSetup: boolean }>('GET', '/status'),

  setup: (body: { email: string; password: string; first_name?: string; last_name?: string }) =>
    request<{ user: AuthUser }>('POST', '/setup', body),

  login: (email: string, password: string) =>
    request<{ user: AuthUser; must_change_password: boolean }>('POST', '/login', {
      email,
      password,
    }),

  logout: () => request<{ ok: boolean }>('POST', '/logout'),

  me: () => request<{ user: AuthUser; sessions: SessionInfo[] }>('GET', '/me'),

  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('POST', '/password', {
      current_password: currentPassword,
      new_password: newPassword,
    }),

  revokeOtherSessions: () => request<{ revoked: number }>('POST', '/sessions/revoke-others'),

  // ---- Invitations ----
  peekInvite: (token: string) =>
    request<{ invite: { email: string; role: Role } }>('GET', `/invite/${encodeURIComponent(token)}`),

  acceptInvite: (body: { token: string; password: string; first_name?: string; last_name?: string }) =>
    request<{ user: AuthUser }>('POST', '/accept', body),

  // ---- User management (admin) ----
  users: () =>
    request<{
      users: AuthUser[];
      invites: InviteRecord[];
      roles: Array<{ role: Role; description: string }>;
    }>('GET', '/users'),

  invite: (body: {
    email: string;
    role: Role;
    first_name?: string;
    last_name?: string;
    properties_access?: string[];
  }) =>
    request<{
      invite: { id: string; email: string; role: Role; token: string; expiresAt: string };
      delivery: { sent: boolean; reason?: string };
    }>('POST', '/users/invite', body),

  revokeInvite: (id: string) => request<{ ok: boolean }>('DELETE', `/users/invite/${id}`),

  updateUser: (
    id: string,
    body: { role?: Role; status?: string; first_name?: string; last_name?: string }
  ) => request<{ user: AuthUser }>('PATCH', `/users/${id}`, body),

  resetUserPassword: (id: string) =>
    request<{ temporary_password: string; delivery: { sent: boolean; reason?: string } }>(
      'POST',
      `/users/${id}/reset-password`
    ),

  deleteUser: (id: string) => request<void>('DELETE', `/users/${id}`),
};
