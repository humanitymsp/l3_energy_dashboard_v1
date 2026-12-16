// Sign in / first-run setup / forced password change.
//
// One page handles all three because they are the same moment in the user's
// journey — "I cannot get in yet" — and bouncing between routes to resolve it
// is disorienting. Which form appears is decided by server state, not by the
// URL, so a half-configured install cannot land you on a dead end.
import { useEffect, useState } from 'react';
import { AlertTriangle, Loader2, Lock, ShieldCheck } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { authApi } from '../lib/authApi';

type Mode = 'login' | 'setup' | 'change-password';

export default function Login() {
  const { needsSetup, signIn, completeSetup, refresh, user, loading } = useAuth();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Server state decides the form, so a fresh install goes straight to setup
  // and a user with an expired temporary password cannot skip the change.
  useEffect(() => {
    if (loading) return;
    if (user?.must_change_password) setMode('change-password');
    else if (needsSetup) setMode('setup');
    else setMode('login');
  }, [needsSetup, user, loading]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    if (mode !== 'login' && password !== confirm) {
      setError('The two passwords do not match');
      return;
    }

    setBusy(true);
    try {
      if (mode === 'login') {
        const signedIn = await signIn(email.trim(), password);
        if (signedIn.must_change_password) {
          setMode('change-password');
          setPassword('');
          setConfirm('');
        }
      } else if (mode === 'setup') {
        await completeSetup({
          email: email.trim(),
          password,
          first_name: firstName.trim() || undefined,
          last_name: lastName.trim() || undefined,
        });
      } else {
        // The forced path has no trustworthy "current" password to supply;
        // the server waives it when must_change_password is set.
        await authApi.changePassword(password === confirm ? '' : '', password);
        await refresh();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <Shell>
        <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin mr-2" />
          Checking session
        </div>
      </Shell>
    );
  }

  const copy = {
    login: {
      heading: 'Sign in',
      blurb: 'Use the account your administrator created for you.',
      action: 'Sign in',
    },
    setup: {
      heading: 'Create the first administrator',
      blurb:
        'This platform has no accounts yet. The account you create here has full access, including user management and platform settings.',
      action: 'Create account',
    },
    'change-password': {
      heading: 'Choose a new password',
      blurb: 'Your password was reset, so you need to set your own before continuing.',
      action: 'Set password',
    },
  }[mode];

  return (
    <Shell>
      <div className="flex items-center gap-2 mb-1">
        {mode === 'setup' ? (
          <ShieldCheck className="h-4 w-4 text-primary" />
        ) : (
          <Lock className="h-4 w-4 text-primary" />
        )}
        <h1 className="text-base font-semibold text-foreground">{copy.heading}</h1>
      </div>
      <p className="text-xs text-muted-foreground mb-5">{copy.blurb}</p>

      <form onSubmit={submit} className="space-y-3">
        {mode === 'setup' && (
          <div className="grid grid-cols-2 gap-2">
            <Input value={firstName} onChange={setFirstName} placeholder="First name" autoFocus />
            <Input value={lastName} onChange={setLastName} placeholder="Last name" />
          </div>
        )}

        {mode !== 'change-password' && (
          <Input
            value={email}
            onChange={setEmail}
            // Accepts either form: operational accounts (e.g. "sabinadmin")
            // have no mailbox, so type="email" would wrongly reject them.
            placeholder={mode === 'login' ? 'Email or username' : 'Email address'}
            type="text"
            autoComplete="username"
            autoFocus={mode === 'login'}
          />
        )}

        <Input
          value={password}
          onChange={setPassword}
          placeholder={mode === 'login' ? 'Password' : 'New password'}
          type="password"
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          autoFocus={mode === 'change-password'}
        />

        {mode !== 'login' && (
          <>
            <Input
              value={confirm}
              onChange={setConfirm}
              placeholder="Confirm password"
              type="password"
              autoComplete="new-password"
            />
            <p className="text-[11px] text-muted-foreground">
              At least 12 characters. Length matters more than symbols — a short phrase of a few
              words is both stronger and easier to remember.
            </p>
          </>
        )}

        <button
          type="submit"
          disabled={busy || !password || (mode !== 'change-password' && !email)}
          className="w-full py-2 rounded bg-primary text-primary-foreground text-sm font-medium disabled:opacity-40 inline-flex items-center justify-center gap-2"
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {busy ? 'Working…' : copy.action}
        </button>
      </form>

      {error && (
        <div className="mt-4 border border-red-500/30 bg-red-500/5 rounded px-3 py-2 text-xs text-red-500 flex items-start gap-2">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {mode === 'login' && (
        <p className="text-[11px] text-muted-foreground mt-5">
          Forgotten your password? An administrator can reset it — there is no self-service reset,
          because this platform may run with no outbound internet access.
        </p>
      )}
    </Shell>
  );
}

function Input({
  value,
  onChange,
  placeholder,
  type = 'text',
  autoComplete,
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  type?: string;
  autoComplete?: string;
  autoFocus?: boolean;
}) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      type={type}
      autoComplete={autoComplete}
      autoFocus={autoFocus}
      className="w-full px-3 py-2 border border-border rounded bg-background text-foreground text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
    />
  );
}

/** Standalone chrome: no app navigation is reachable before signing in. */
export function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="flex flex-col items-center mb-6">
          <img
            src="/sabin-cdc-logo.jpg"
            alt="Sabin Community Development"
            className="h-10 w-auto object-contain rounded mb-3"
          />
          <div className="text-center">
            <div className="text-sm font-semibold text-foreground">Smart Platform</div>
            <div className="text-[11px] text-muted-foreground">
              Utilities, laundry and access management
            </div>
          </div>
        </div>

        <div className="border border-border rounded-md bg-card p-5">{children}</div>

        <p className="text-center text-[10px] text-muted-foreground mt-5">
          Sabin Community Development · operated by Humanity MSP
        </p>
      </div>
    </div>
  );
}
