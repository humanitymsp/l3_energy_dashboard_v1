// Session state for the app shell.
//
// There is no token held here: the session is an httpOnly cookie the browser
// sends automatically. This context only tracks *who* is signed in, so the UI
// can render the right navigation and gate admin screens.
//
// Server-side checks remain authoritative. Hiding a link is a usability
// measure, not a security one.
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AuthUser, Role, authApi } from '../lib/authApi';

interface AuthState {
  user: AuthUser | null;
  loading: boolean;
  /** True when no administrator exists yet - the app shows first-run setup. */
  needsSetup: boolean;
  signIn: (email: string, password: string) => Promise<AuthUser>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
  completeSetup: (body: {
    email: string;
    password: string;
    first_name?: string;
    last_name?: string;
  }) => Promise<AuthUser>;
  hasRole: (minimum: Role) => boolean;
}

const RANK: Record<Role, number> = { viewer: 1, manager: 2, admin: 3 };

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const result = await authApi.me();
      setUser(result.user);
      setNeedsSetup(false);
    } catch {
      setUser(null);
      // Only ask the server about setup when we are NOT signed in; a 401 on
      // /me is the normal state for an anonymous visitor.
      try {
        const status = await authApi.status();
        setNeedsSetup(status.needsSetup);
      } catch {
        setNeedsSetup(false);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const signIn = useCallback(async (email: string, password: string) => {
    const result = await authApi.login(email, password);
    setUser(result.user);
    setNeedsSetup(false);
    return result.user;
  }, []);

  const signOut = useCallback(async () => {
    try {
      await authApi.logout();
    } finally {
      setUser(null);
    }
  }, []);

  const completeSetup = useCallback(
    async (body: { email: string; password: string; first_name?: string; last_name?: string }) => {
      const result = await authApi.setup(body);
      setUser(result.user);
      setNeedsSetup(false);
      return result.user;
    },
    []
  );

  const hasRole = useCallback(
    (minimum: Role) => !!user && RANK[user.role] >= RANK[minimum],
    [user]
  );

  const value = useMemo(
    () => ({ user, loading, needsSetup, signIn, signOut, refresh, completeSetup, hasRole }),
    [user, loading, needsSetup, signIn, signOut, refresh, completeSetup, hasRole]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return context;
}
