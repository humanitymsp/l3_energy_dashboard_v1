import { ReactNode, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Activity,
  AlertCircle,
  BookOpen,
  Building2,
  ChevronDown,
  Gauge,
  LogOut,
  Menu,
  Moon,
  Server,
  Settings,
  SlidersHorizontal,
  Sun,
  Shirt,
  Wrench,
  Users,
  X,
} from 'lucide-react';
import { useTheme } from '../contexts/ThemeContext';
import { useAuth } from '../contexts/AuthContext';

interface LayoutProps {
  children: ReactNode;
}

interface NavItem {
  name: string;
  href: string;
  icon: any;
  description?: string;
}

// Split by how often it is used, not by what it is. Four daily destinations
// stay in the bar; setup and administration live behind one menu. Nine flat
// items was more than a top bar can carry legibly.
const PRIMARY: NavItem[] = [
  { name: 'Overview', href: '/', icon: Gauge },
  { name: 'Laundry', href: '/laundry', icon: Shirt },
  { name: 'Alerts', href: '/alerts', icon: AlertCircle },
  { name: 'Monitoring', href: '/monitoring', icon: Activity },
  { name: 'Guide', href: '/wiki', icon: BookOpen },
];

const MANAGE: NavItem[] = [
  { name: 'Properties', href: '/admin', icon: Building2, description: 'Buildings, units, devices' },
  { name: 'Devices', href: '/devices', icon: Server, description: 'Meters and sensors' },
  { name: 'Integrations', href: '/integrations', icon: Settings, description: 'External systems' },
  {
    name: 'Platform admin',
    href: '/admin/platform',
    icon: SlidersHorizontal,
    description: 'Config, certificates, services',
  },
  ...(import.meta.env.VITE_ENABLE_FLEET === 'true'
    ? [{ name: 'Fleet health', href: '/fleet', icon: Wrench, description: 'All properties' }]
    : []),
];

const ALL = [...PRIMARY, ...MANAGE];

/**
 * The active item is the LONGEST matching route, not the first.
 *
 * A simple equality check left sub-routes unhighlighted (/laundry/labels showed
 * nothing selected), and a naive startsWith made /admin claim /admin/platform.
 */
function activeHref(pathname: string): string {
  let best = '';
  for (const item of ALL) {
    const matches =
      item.href === '/' ? pathname === '/' : pathname === item.href || pathname.startsWith(`${item.href}/`);
    if (matches && item.href.length > best.length) {
      best = item.href;
    }
  }
  return best;
}

export default function Layout({ children }: LayoutProps) {
  const location = useLocation();
  const { isDarkMode, toggleTheme } = useTheme();
  const { user, signOut, hasRole } = useAuth();
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const manageRef = useRef<HTMLDivElement>(null);

  const active = activeHref(location.pathname);
  const manageActive = MANAGE.some((item) => item.href === active);

  // Close the menu on outside click and on Escape - a dropdown that traps the
  // pointer is a small thing that makes a UI feel broken.
  useEffect(() => {
    function onClick(event: MouseEvent) {
      if (manageRef.current && !manageRef.current.contains(event.target as Node)) {
        setManageOpen(false);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setManageOpen(false);
        setMobileOpen(false);
      }
    }
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  // Route changes should always dismiss navigation UI.
  useEffect(() => {
    setMobileOpen(false);
    setManageOpen(false);
  }, [location.pathname]);

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-50 bg-card border-b border-border">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-14 gap-4">
            {/* Brand */}
            <Link to="/" className="flex items-center gap-2.5 min-w-0 flex-shrink-0">
              <img
                src="/sabin-cdc-logo.jpg"
                alt="Sabin Community Development"
                className="h-7 w-auto object-contain rounded-sm"
              />
              <span className="hidden sm:block text-sm font-semibold text-foreground whitespace-nowrap">
                Smart Platform
              </span>
            </Link>

            {/* Primary navigation */}
            <nav className="hidden md:flex items-center gap-0.5 flex-1">
              {PRIMARY.map((item) => {
                const Icon = item.icon;
                const isActive = active === item.href;
                return (
                  <Link
                    key={item.href}
                    to={item.href}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[13px] transition-colors ${
                      isActive
                        ? 'bg-primary/10 text-primary font-medium'
                        : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {item.name}
                  </Link>
                );
              })}

              {/* Manage menu */}
              <div className="relative" ref={manageRef}>
                <button
                  onClick={() => setManageOpen(!manageOpen)}
                  aria-expanded={manageOpen}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[13px] transition-colors ${
                    manageActive
                      ? 'bg-primary/10 text-primary font-medium'
                      : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                  }`}
                >
                  <Wrench className="h-4 w-4" />
                  Manage
                  <ChevronDown className={`h-3 w-3 transition-transform ${manageOpen ? 'rotate-180' : ''}`} />
                </button>

                {manageOpen && (
                  <div className="absolute left-0 mt-1 w-64 rounded-md border border-border bg-card shadow-lg py-1 z-50">
                    {MANAGE.map((item) => {
                      const Icon = item.icon;
                      const isActive = active === item.href;
                      return (
                        <Link
                          key={item.href}
                          to={item.href}
                          className={`flex items-start gap-2.5 px-3 py-2 text-[13px] transition-colors ${
                            isActive
                              ? 'bg-primary/10 text-primary'
                              : 'text-foreground hover:bg-accent'
                          }`}
                        >
                          <Icon className="h-4 w-4 mt-0.5 flex-shrink-0 text-muted-foreground" />
                          <span className="min-w-0">
                            <span className="block">{item.name}</span>
                            {item.description && (
                              <span className="block text-[11px] text-muted-foreground">
                                {item.description}
                              </span>
                            )}
                          </span>
                        </Link>
                      );
                    })}
                  </div>
                )}
              </div>
            </nav>

            {/* Right side */}
            <div className="flex items-center gap-1 flex-shrink-0">
              <button
                onClick={toggleTheme}
                className="p-2 rounded text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                aria-label={isDarkMode ? 'Switch to light mode' : 'Switch to dark mode'}
                title={isDarkMode ? 'Light mode' : 'Dark mode'}
              >
                {isDarkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>

              {/* Account menu. Carries the signed-in identity, the role (so
                  it is obvious why something is hidden) and sign-out. */}
              <div className="relative" ref={accountRef}>
                <button
                  onClick={() => setAccountOpen(!accountOpen)}
                  aria-expanded={accountOpen}
                  className="inline-flex items-center gap-1.5 px-2 py-1.5 rounded text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <span className="h-6 w-6 rounded-full bg-primary/10 text-primary inline-flex items-center justify-center text-[10px] font-semibold uppercase">
                    {(user?.first_name?.[0] || user?.email?.[0] || '?').toUpperCase()}
                  </span>
                  <span className="hidden lg:block max-w-[9rem] truncate">
                    {user?.first_name || user?.email}
                  </span>
                  <ChevronDown className={`h-3 w-3 transition-transform ${accountOpen ? 'rotate-180' : ''}`} />
                </button>

                {accountOpen && (
                  <div className="absolute right-0 mt-1 w-60 rounded-md border border-border bg-card shadow-lg py-1 z-50">
                    <div className="px-3 py-2 border-b border-border">
                      <div className="text-xs text-foreground truncate">
                        {[user?.first_name, user?.last_name].filter(Boolean).join(' ') || 'Account'}
                      </div>
                      <div className="text-[11px] font-mono text-muted-foreground truncate">
                        {user?.email}
                      </div>
                      <div className="mt-1 inline-block text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                        {user?.role}
                      </div>
                    </div>

                    {hasRole('admin') && (
                      <Link
                        to="/users"
                        className="flex items-center gap-2 px-3 py-2 text-[13px] text-foreground hover:bg-accent"
                      >
                        <Users className="h-4 w-4 text-muted-foreground" />
                        Users
                      </Link>
                    )}

                    <button
                      onClick={() => void signOut()}
                      className="w-full flex items-center gap-2 px-3 py-2 text-[13px] text-foreground hover:bg-accent"
                    >
                      <LogOut className="h-4 w-4 text-muted-foreground" />
                      Sign out
                    </button>
                  </div>
                )}
              </div>

              <button
                onClick={() => setMobileOpen(!mobileOpen)}
                className="md:hidden p-2 rounded text-foreground hover:bg-accent"
                aria-label="Toggle navigation"
                aria-expanded={mobileOpen}
              >
                {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
              </button>
            </div>
          </div>
        </div>

        {/* Mobile navigation */}
        {mobileOpen && (
          <div className="md:hidden border-t border-border bg-card max-h-[70vh] overflow-y-auto">
            <nav className="px-3 py-2">
              {PRIMARY.map((item) => {
                const Icon = item.icon;
                const isActive = active === item.href;
                return (
                  <Link
                    key={item.href}
                    to={item.href}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded text-sm ${
                      isActive ? 'bg-primary/10 text-primary font-medium' : 'text-foreground hover:bg-accent'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {item.name}
                  </Link>
                );
              })}

              <div className="mt-2 pt-2 border-t border-border">
                <div className="px-3 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                  Manage
                </div>
                {MANAGE.map((item) => {
                  const Icon = item.icon;
                  const isActive = active === item.href;
                  return (
                    <Link
                      key={item.href}
                      to={item.href}
                      className={`flex items-center gap-3 px-3 py-2.5 rounded text-sm ${
                        isActive ? 'bg-primary/10 text-primary font-medium' : 'text-foreground hover:bg-accent'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                      {item.name}
                    </Link>
                  );
                })}
              </div>
            </nav>
          </div>
        )}
      </header>

      {/* min-w-0 is load-bearing: without it a wide child (a table, the
          fixed-width label sheet) forces this container past the viewport
          instead of being allowed to shrink and scroll internally. */}
      <main className="max-w-7xl w-full min-w-0 mx-auto py-5 px-4 sm:px-6 lg:px-8">{children}</main>
    </div>
  );
}
