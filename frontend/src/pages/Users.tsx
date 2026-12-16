// User management. Admin only — the server enforces this; hiding the nav link
// is only a usability measure.
import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  Mail,
  Trash2,
  UserPlus,
} from 'lucide-react';
import { AuthUser, InviteRecord, Role, authApi } from '../lib/authApi';
import { useAuth } from '../contexts/AuthContext';

const ROLE_TONE: Record<Role, string> = {
  admin: 'bg-primary/10 text-primary',
  manager: 'bg-amber-500/10 text-amber-600 dark:text-amber-500',
  viewer: 'bg-muted text-muted-foreground',
};

export default function Users() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [invites, setInvites] = useState<InviteRecord[]>([]);
  const [roles, setRoles] = useState<Array<{ role: Role; description: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Shown once after an invite or reset, because the server will never
  // disclose these values again.
  const [oneTime, setOneTime] = useState<{ label: string; value: string; note: string } | null>(null);

  const [showInvite, setShowInvite] = useState(false);
  const [form, setForm] = useState<{ email: string; role: Role; first_name: string; last_name: string }>({
    email: '',
    role: 'viewer',
    first_name: '',
    last_name: '',
  });

  const load = useCallback(async () => {
    try {
      const result = await authApi.users();
      setUsers(result.users);
      setInvites(result.invites);
      setRoles(result.roles);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load users');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function act<T>(key: string, fn: () => Promise<T>, success?: string): Promise<T | undefined> {
    setBusy(key);
    setError(null);
    try {
      const result = await fn();
      if (success) setNotice(success);
      await load();
      return result;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  async function submitInvite(event: React.FormEvent) {
    event.preventDefault();
    const result = await act('invite', () =>
      authApi.invite({
        email: form.email.trim(),
        role: form.role,
        first_name: form.first_name.trim() || undefined,
        last_name: form.last_name.trim() || undefined,
      })
    );

    if (result) {
      setShowInvite(false);
      setForm({ email: '', role: 'viewer', first_name: '', last_name: '' });

      const link = `${window.location.origin}/accept-invite?token=${result.invite.token}`;
      setOneTime({
        label: result.delivery.sent ? 'Invitation sent — link also shown here' : 'Invitation link',
        value: link,
        note: result.delivery.sent
          ? `Emailed to ${result.invite.email}. This link is shown once; copy it if you need to send it another way.`
          : `Email was not sent (${result.delivery.reason}). Send this link to ${result.invite.email} yourself — it is shown once and cannot be retrieved again.`,
      });
    }
  }

  const pendingInvites = invites.filter((invite) => invite.pending);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading users
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground">Users</h1>
          <p className="text-xs text-muted-foreground">
            {users.length} account{users.length === 1 ? '' : 's'}
            {pendingInvites.length > 0 && ` · ${pendingInvites.length} invitation pending`}
          </p>
        </div>
        <button
          onClick={() => setShowInvite(!showInvite)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded bg-primary text-primary-foreground hover:opacity-90"
        >
          <UserPlus className="h-3.5 w-3.5" />
          Invite user
        </button>
      </header>

      {error && (
        <div className="border border-red-500/30 bg-red-500/5 rounded px-3 py-2 text-xs text-red-500 flex items-start gap-2">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
          {error}
        </div>
      )}
      {notice && (
        <div className="border border-emerald-500/30 bg-emerald-500/5 rounded px-3 py-2 text-xs text-foreground flex items-start gap-2">
          <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 flex-shrink-0 text-emerald-500" />
          {notice}
        </div>
      )}

      {oneTime && (
        <div className="border border-amber-500/40 bg-amber-500/5 rounded-md p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-foreground">{oneTime.label}</div>
              <p className="text-[11px] text-muted-foreground mt-0.5">{oneTime.note}</p>
            </div>
            <button
              onClick={() => setOneTime(null)}
              className="text-[11px] text-muted-foreground hover:text-foreground"
            >
              dismiss
            </button>
          </div>
          <div className="mt-2 flex gap-1.5">
            <code className="flex-1 min-w-0 px-2 py-1.5 bg-background border border-border rounded text-[11px] font-mono break-all">
              {oneTime.value}
            </code>
            <button
              onClick={() => {
                navigator.clipboard.writeText(oneTime.value);
                setNotice('Copied to clipboard');
              }}
              className="px-2 py-1.5 text-xs rounded border border-border hover:bg-accent inline-flex items-center gap-1 flex-shrink-0"
            >
              <Copy className="h-3 w-3" />
              Copy
            </button>
          </div>
        </div>
      )}

      {showInvite && (
        <form onSubmit={submitInvite} className="border border-border rounded-md bg-card p-4">
          <h2 className="text-[13px] font-semibold text-foreground mb-3">Invite a user</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              placeholder="Email address"
              type="email"
              required
              className="px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs sm:col-span-2"
            />
            <input
              value={form.first_name}
              onChange={(e) => setForm({ ...form, first_name: e.target.value })}
              placeholder="First name (optional)"
              className="px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs"
            />
            <input
              value={form.last_name}
              onChange={(e) => setForm({ ...form, last_name: e.target.value })}
              placeholder="Last name (optional)"
              className="px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs"
            />
          </div>

          <div className="mt-3 space-y-1.5">
            {roles.map((entry) => (
              <label
                key={entry.role}
                className={`flex items-start gap-2 px-2.5 py-2 rounded border cursor-pointer transition-colors ${
                  form.role === entry.role
                    ? 'border-primary bg-primary/5'
                    : 'border-border hover:bg-accent'
                }`}
              >
                <input
                  type="radio"
                  name="role"
                  checked={form.role === entry.role}
                  onChange={() => setForm({ ...form, role: entry.role })}
                  className="mt-0.5"
                />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-foreground capitalize">
                    {entry.role}
                  </span>
                  <span className="block text-[11px] text-muted-foreground">{entry.description}</span>
                </span>
              </label>
            ))}
          </div>

          <div className="flex gap-2 mt-3">
            <button
              type="submit"
              disabled={busy === 'invite' || !form.email.trim()}
              className="px-3 py-1.5 text-xs rounded bg-primary text-primary-foreground disabled:opacity-40 inline-flex items-center gap-1.5"
            >
              {busy === 'invite' ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Mail className="h-3 w-3" />
              )}
              Send invitation
            </button>
            <button
              type="button"
              onClick={() => setShowInvite(false)}
              className="px-3 py-1.5 text-xs rounded border border-border text-foreground hover:bg-accent"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Accounts */}
      <section className="border border-border rounded-md bg-card">
        <header className="px-4 py-2.5 border-b border-border">
          <h2 className="text-[13px] font-semibold text-foreground">Accounts</h2>
        </header>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-muted-foreground border-b border-border">
                <th className="text-left font-medium px-4 py-1.5">User</th>
                <th className="text-left font-medium px-3 py-1.5">Role</th>
                <th className="text-left font-medium px-3 py-1.5">Status</th>
                <th className="text-left font-medium px-3 py-1.5">Last sign-in</th>
                <th className="text-right font-medium px-4 py-1.5">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((account) => {
                const isMe = account.id === me?.id;
                return (
                  <tr key={account.id} className="border-b border-border/50 last:border-0">
                    <td className="px-4 py-2">
                      <div className="text-sm text-foreground">
                        {[account.first_name, account.last_name].filter(Boolean).join(' ') || '—'}
                        {isMe && <span className="ml-2 text-[10px] text-muted-foreground">(you)</span>}
                      </div>
                      <div className="text-[11px] font-mono text-muted-foreground break-all">
                        {account.email}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <select
                        value={account.role}
                        disabled={busy === account.id}
                        onChange={(e) =>
                          act(
                            account.id,
                            () => authApi.updateUser(account.id, { role: e.target.value as Role }),
                            `${account.email} is now ${e.target.value}`
                          )
                        }
                        className={`px-1.5 py-0.5 rounded text-xs border-0 ${ROLE_TONE[account.role]}`}
                      >
                        {roles.map((entry) => (
                          <option key={entry.role} value={entry.role}>
                            {entry.role}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            account.status === 'active' ? 'bg-emerald-500' : 'bg-red-500'
                          }`}
                        />
                        <span className="text-xs text-foreground">{account.status}</span>
                      </span>
                      {account.must_change_password && (
                        <div className="text-[10px] text-amber-500">password change pending</div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-[11px] font-mono text-muted-foreground">
                      {account.last_login_at
                        ? new Date(account.last_login_at).toLocaleString()
                        : 'never'}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <div className="inline-flex gap-1">
                        <button
                          onClick={async () => {
                            if (
                              !window.confirm(
                                `Reset the password for ${account.email}? Their current password stops working immediately and all their sessions end.`
                              )
                            )
                              return;
                            const result = await act(account.id, () =>
                              authApi.resetUserPassword(account.id)
                            );
                            if (result) {
                              setOneTime({
                                label: result.delivery.sent
                                  ? 'Password reset — emailed'
                                  : 'Temporary password',
                                value: result.temporary_password,
                                note: result.delivery.sent
                                  ? `Emailed to ${account.email}. Shown here once in case it does not arrive.`
                                  : `Email was not sent (${result.delivery.reason}). Give this to ${account.email} — it is shown once.`,
                              });
                            }
                          }}
                          disabled={busy === account.id}
                          title="Reset password"
                          className="px-1.5 py-1 rounded border border-border hover:bg-accent disabled:opacity-40"
                        >
                          <KeyRound className="h-3 w-3" />
                        </button>

                        <button
                          onClick={() =>
                            act(
                              account.id,
                              () =>
                                authApi.updateUser(account.id, {
                                  status: account.status === 'active' ? 'suspended' : 'active',
                                }),
                              `${account.email} ${
                                account.status === 'active' ? 'suspended' : 'reactivated'
                              }`
                            )
                          }
                          disabled={busy === account.id || isMe}
                          title={isMe ? 'You cannot suspend yourself' : 'Suspend / reactivate'}
                          className="px-1.5 py-1 text-[11px] rounded border border-border hover:bg-accent disabled:opacity-40"
                        >
                          {account.status === 'active' ? 'Suspend' : 'Activate'}
                        </button>

                        <button
                          onClick={() => {
                            if (
                              !window.confirm(
                                `Permanently delete ${account.email}? Their audit history is retained.`
                              )
                            )
                              return;
                            act(account.id, () => authApi.deleteUser(account.id), 'Account deleted');
                          }}
                          disabled={busy === account.id || isMe}
                          title={isMe ? 'You cannot delete your own account' : 'Delete'}
                          className="px-1.5 py-1 rounded border border-red-500/40 text-red-500 hover:bg-red-500/10 disabled:opacity-40"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Pending invitations */}
      {pendingInvites.length > 0 && (
        <section className="border border-border rounded-md bg-card">
          <header className="px-4 py-2.5 border-b border-border">
            <h2 className="text-[13px] font-semibold text-foreground">Pending invitations</h2>
          </header>
          <div className="divide-y divide-border/50">
            {pendingInvites.map((invite) => (
              <div key={invite.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm text-foreground font-mono break-all">{invite.email}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {invite.role} · invited by {invite.invited_by || 'unknown'} · expires{' '}
                    {new Date(invite.expires_at).toLocaleDateString()}
                  </div>
                </div>
                <button
                  onClick={() =>
                    act(invite.id, () => authApi.revokeInvite(invite.id), 'Invitation revoked')
                  }
                  disabled={busy === invite.id}
                  className="px-2 py-1 text-xs rounded border border-border hover:bg-accent disabled:opacity-40 flex-shrink-0"
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
