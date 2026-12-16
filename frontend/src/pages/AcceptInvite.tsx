// Invitation acceptance. Reached from the link in the invite email.
//
// Standalone, like the login page: the invitee has no session yet, so no app
// navigation should be reachable.
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { authApi } from '../lib/authApi';
import { useAuth } from '../contexts/AuthContext';
import { Shell } from './Login';

export default function AcceptInvite() {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const navigate = useNavigate();
  const { refresh } = useAuth();

  const [invite, setInvite] = useState<{ email: string; role: string } | null>(null);
  const [checking, setChecking] = useState(true);
  const [invalid, setInvalid] = useState<string | null>(null);

  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Validate the token before showing a form, so an expired link says so
  // immediately rather than after the user has typed a password.
  useEffect(() => {
    if (!token) {
      setInvalid('This link is missing its invitation token.');
      setChecking(false);
      return;
    }
    authApi
      .peekInvite(token)
      .then((result) => setInvite(result.invite))
      .catch((err) => setInvalid(err instanceof Error ? err.message : 'Invitation is not valid'))
      .finally(() => setChecking(false));
  }, [token]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError('The two passwords do not match');
      return;
    }

    setBusy(true);
    try {
      await authApi.acceptInvite({
        token,
        password,
        first_name: firstName.trim() || undefined,
        last_name: lastName.trim() || undefined,
      });
      await refresh();
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not complete setup');
    } finally {
      setBusy(false);
    }
  }

  if (checking) {
    return (
      <Shell>
        <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin mr-2" />
          Checking invitation
        </div>
      </Shell>
    );
  }

  if (invalid || !invite) {
    return (
      <Shell>
        <div className="text-center py-4">
          <AlertTriangle className="h-7 w-7 text-red-500 mx-auto mb-3" />
          <h1 className="text-sm font-semibold text-foreground">Invitation not valid</h1>
          <p className="text-xs text-muted-foreground mt-2">{invalid}</p>
          <p className="text-[11px] text-muted-foreground mt-3">
            Invitations expire and can only be used once. Ask an administrator to send a new one.
          </p>
          <button
            onClick={() => navigate('/login', { replace: true })}
            className="mt-4 text-xs text-primary hover:underline"
          >
            Go to sign in
          </button>
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="flex items-center gap-2 mb-1">
        <CheckCircle2 className="h-4 w-4 text-emerald-500" />
        <h1 className="text-base font-semibold text-foreground">Set up your account</h1>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        You have been invited as <strong className="text-foreground">{invite.role}</strong>.
      </p>

      <div className="border border-border rounded px-3 py-2 mb-4">
        <div className="text-[11px] text-muted-foreground">Your sign-in email</div>
        <div className="text-sm font-mono text-foreground break-all">{invite.email}</div>
      </div>

      <form onSubmit={submit} className="space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <input
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            placeholder="First name"
            autoFocus
            className="w-full px-3 py-2 border border-border rounded bg-background text-foreground text-sm"
          />
          <input
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            placeholder="Last name"
            className="w-full px-3 py-2 border border-border rounded bg-background text-foreground text-sm"
          />
        </div>

        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Choose a password"
          autoComplete="new-password"
          className="w-full px-3 py-2 border border-border rounded bg-background text-foreground text-sm"
        />
        <input
          type="password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          placeholder="Confirm password"
          autoComplete="new-password"
          className="w-full px-3 py-2 border border-border rounded bg-background text-foreground text-sm"
        />
        <p className="text-[11px] text-muted-foreground">
          At least 12 characters. A short phrase of a few words is stronger than a scrambled word
          and easier to remember.
        </p>

        <button
          type="submit"
          disabled={busy || !password}
          className="w-full py-2 rounded bg-primary text-primary-foreground text-sm font-medium disabled:opacity-40 inline-flex items-center justify-center gap-2"
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {busy ? 'Creating account…' : 'Create account'}
        </button>
      </form>

      {error && (
        <div className="mt-4 border border-red-500/30 bg-red-500/5 rounded px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}
    </Shell>
  );
}
