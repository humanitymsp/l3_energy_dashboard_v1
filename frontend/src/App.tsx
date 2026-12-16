import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import Layout from './components/Layout';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { Role } from './lib/authApi';
import Login from './pages/Login';
import AcceptInvite from './pages/AcceptInvite';
import Dashboard from './pages/Dashboard';
import PropertyView from './pages/PropertyView';
import BuildingView from './pages/BuildingView';
import UnitView from './pages/UnitView';
import AlertsView from './pages/AlertsView';
import IntegrationsView from './pages/IntegrationsView';
import UniFiIntegrationView from './pages/UniFiIntegrationView';
import DeviceMonitoring from './pages/DeviceMonitoring';
import MonitoringDashboard from './pages/MonitoringDashboard';
import SecurityMonitoring from './pages/SecurityMonitoring';
import LaundryOps from './pages/LaundryOps';
import LaundryLabels from './pages/LaundryLabels';
import MachinePay from './pages/MachinePay';
import FleetDashboard from './pages/FleetDashboard';
import AdminConsole from './pages/AdminConsole';
import AdminManagement from './pages/AdminManagement';
import Users from './pages/Users';
import Wiki from './pages/Wiki';

function FullPageSpinner() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="flex items-center text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading
      </div>
    </div>
  );
}

/**
 * Gate for authenticated areas.
 *
 * Server-side checks remain authoritative — this only decides what to render,
 * so a user who manipulates the client still gets 401/403 from the API.
 */
function Protected({ children, minimum }: { children: React.ReactNode; minimum?: Role }) {
  const { user, loading, hasRole } = useAuth();
  const location = useLocation();

  if (loading) return <FullPageSpinner />;

  if (!user) {
    // Remember where they were heading so sign-in can return them there.
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  // A forced password change blocks everything else.
  if (user.must_change_password) return <Navigate to="/login" replace />;

  if (minimum && !hasRole(minimum)) {
    return (
      <div className="max-w-md mx-auto mt-16 border border-border rounded-md bg-card p-6 text-center">
        <h1 className="text-sm font-semibold text-foreground">Not available to your role</h1>
        <p className="text-xs text-muted-foreground mt-2">
          This section requires the <strong>{minimum}</strong> role. You are signed in as{' '}
          <strong>{user.role}</strong>.
        </p>
      </div>
    );
  }

  return <>{children}</>;
}

/** Keeps signed-in users away from the login screen. */
function PublicOnly({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <FullPageSpinner />;
  if (user && !user.must_change_password) return <Navigate to="/" replace />;
  return <>{children}</>;
}

function AppRoutes() {
  return (
    <Routes>
      {/* Customer-facing QR target. Unauthenticated by necessity: a resident
          scanning a machine label has no account. */}
      <Route path="/machine/:qrCode" element={<MachinePay />} />

      <Route
        path="/login"
        element={
          <PublicOnly>
            <Login />
          </PublicOnly>
        }
      />
      <Route path="/accept-invite" element={<AcceptInvite />} />

      <Route
        path="*"
        element={
          <Protected>
            <Layout>
              <Routes>
                <Route path="/" element={<Dashboard />} />
                <Route path="/properties/:propertyId" element={<PropertyView />} />
                <Route path="/buildings/:buildingId" element={<BuildingView />} />
                <Route path="/units/:unitId" element={<UnitView />} />
                <Route path="/alerts" element={<AlertsView />} />
                <Route path="/devices" element={<DeviceMonitoring />} />
                <Route path="/integrations" element={<IntegrationsView />} />
                <Route path="/integrations/unifi" element={<UniFiIntegrationView />} />
                <Route path="/monitoring" element={<MonitoringDashboard />} />
                <Route path="/monitoring/security" element={<SecurityMonitoring />} />
                <Route path="/laundry" element={<LaundryOps />} />
                <Route path="/laundry/labels" element={<LaundryLabels />} />
                {/* Documentation. Available to every signed-in role - training
                    material is no use if only admins can read it. */}
                <Route path="/wiki" element={<Wiki />} />

                {/* Admin-only areas */}
                <Route
                  path="/users"
                  element={
                    <Protected minimum="admin">
                      <Users />
                    </Protected>
                  }
                />
                <Route
                  path="/admin"
                  element={
                    <Protected minimum="manager">
                      <AdminManagement />
                    </Protected>
                  }
                />
                <Route
                  path="/admin/platform"
                  element={
                    <Protected minimum="admin">
                      <AdminConsole />
                    </Protected>
                  }
                />
                <Route
                  path="/fleet"
                  element={
                    <Protected minimum="admin">
                      <FleetDashboard />
                    </Protected>
                  }
                />

                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Layout>
          </Protected>
        }
      />
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}
