import React, { useState } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
// import { Container } from 'react-bootstrap';
import Sidebar from './components/Sidebar';
import Header from './components/Header';
import Footer from './components/Footer';
import Home from './pages/Home';
import AccountProfile from './pages/account/Profile';
import AccountNotificationsSettings from './pages/account/NotificationsSettings';
import AccountBilling from './pages/account/Billing';
import AccountAccessKeys from './pages/account/AccessKeys';
import AccountMembers from './pages/account/Members';
import UserProfile from './pages/UserProfile';
import Organizations from './pages/Organizations';
import AdminOrganizations from './pages/admin/AdminOrganizations';
import AddOrganization from './pages/AddOrganization';
import EditOrganization from './pages/EditOrganization';
import Devices from './pages/Devices';
import DeviceInfo from './pages/DeviceInfo';
import Tunnels from './pages/Tunnels';
import Tokens from './pages/Tokens';
import GettingStarted from './pages/GettingStarted';
import Login from './pages/Login';
import VerifyAccount from './pages/VerifyAccount';
import ResetPassword from './pages/ResetPassword';
import About from './pages/About';
import PathLabels from './pages/PathLabels';
import PathSelectionPolicy from './pages/PathSelectionPolicy';
import PathSelectionPolicyEditor from './pages/PathSelectionPolicyEditor';
import QoS from './pages/QoS';
import QoSEditor from './pages/QoSEditor';
import FirewallPolicies from './pages/FirewallPolicies';
import FirewallPolicyEditor from './pages/FirewallPolicyEditor';
import IpsecPeering from './pages/IpsecPeering';
import IpsecPeeringEditor from './pages/IpsecPeeringEditor';
import HighAvailability from './pages/HighAvailability';
import HighAvailabilityEditor from './pages/HighAvailabilityEditor';
import DeviceUpgrade from './pages/DeviceUpgrade';
import Jobs from './pages/Jobs';
import Notifications from './pages/Notifications';
import AppStore from './pages/AppStore';
import LinkMonitors from './pages/LinkMonitors';
import DeviceTemplates from './pages/DeviceTemplates';
import ApplicationIdentification from './pages/ApplicationIdentification';
import WorldMapDashboard from './pages/dashboards/WorldMap';
import NetworkConnectivity from './pages/dashboards/NetworkConnectivity';
import TrafficDashboard from './pages/dashboards/TrafficDashboard';
import Netflow from './pages/Netflow';
import NetworkAnalytics from './pages/NetworkAnalytics';
import AppDiversions from './pages/AppDiversions';
import Vrfs from './pages/Vrfs';
import NetworkHealing from './pages/NetworkHealing';
import { useAuth } from './auth/AuthContext';
import { clearSessionIfCurrent, getSessionGeneration, getSessionToken } from './auth/session';
import api from './services/api';
import Forbidden from './components/Forbidden';
import Register from './pages/Register';
import './styles/App.css';
import './styles/layout.css';
import './styles/unified-table.css';

function Guard({ permKey, method = 'get', editor = false, element }) {
  const { can } = useAuth();
  const { id } = useParams();
  const operation = editor ? (id === 'new' ? 'post' : 'put') : method;
  return can(permKey, operation) ? element : <Forbidden />;
}

function App() {
  const { isAuthenticated, isAdmin, scope } = useAuth();
  const [sidebarCollapsed] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const handleLogin = () => navigate('/home', { replace: true });
  const handleLogout = async () => {
    const token = getSessionToken();
    const generation = getSessionGeneration();
    try {
      await api.get('/users/logout');
    } catch (_error) {
      // Best effort: a failed revocation must not keep the local session active.
    } finally {
      const cleared = clearSessionIfCurrent(token, generation);
      if (cleared || !getSessionToken()) navigate('/login', { replace: true });
    }
  };

  // Sidebar toggle removed from header; keeping state & logic placeholder if reintroduced later.
  // const toggleSidebar = () => setSidebarCollapsed(!sidebarCollapsed);

  // Always handle password reset links regardless of auth state so a signed-in
  // session does not skip the reset page or keep the secret token in the URL.
  if (location.pathname === '/reset-password' || location.pathname.startsWith('/reset-password/')) {
    return <ResetPassword />;
  }

  if (!isAuthenticated) {
    // Unauthenticated routes (login, register, verify-account)
    if (location.pathname === '/register') return <Register />;
    if (location.pathname.startsWith('/verify-account')) return <VerifyAccount />;
    return <Login onLogin={handleLogin} />;
  }

  return (
    <div className="app app-root">
      <Header key={scope} onLogout={handleLogout} />
      <Sidebar collapsed={sidebarCollapsed} />
      <div className={`content-area ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        <div className="page-content" key={location.pathname.startsWith('/organizations') ? 'organizations' : scope}>
          <Routes>
            <Route path="/" element={<Navigate to="/home" replace />} />
            <Route path="/home" element={<Home />} />
            <Route path="/account" element={<Navigate to="/account/profile" replace />} />
            <Route path="/account/profile" element={<Guard permKey="accounts" element={<AccountProfile />} />} />
              <Route path="/account/organizations" element={<Navigate to="/organizations" replace />} />
            <Route path="/account/notifications" element={<Guard permKey="notifications" element={<AccountNotificationsSettings />} />} />
            <Route path="/account/billing" element={<Guard permKey="billing" element={<AccountBilling />} />} />
            { /* Users page guarded by dedicated 'members' permission */ }
            <Route path="/users/profile" element={<UserProfile />} />
            <Route path="/users" element={<Guard permKey="members" element={<AccountMembers />} />} />
            <Route path="/account/members" element={<Navigate to="/users" replace />} />
            <Route path="/account/access-keys" element={<Guard permKey="accesstokens" element={<AccountAccessKeys />} />} />
            <Route path="/organizations" element={<Guard permKey="organizations" element={<Organizations />} />} />
            <Route path="/admin/organizations" element={isAdmin ? <AdminOrganizations /> : <Forbidden />} />
            <Route path="/organizations/add" element={<Guard permKey="organizations" method="post" element={<AddOrganization />} />} />
            <Route path="/organizations/edit/:id" element={<Guard permKey="organizations" method="put" element={<EditOrganization />} />} />
            <Route path="/devices" element={<Guard permKey="devices" element={<Devices />} />} />
            <Route path="/devices/:deviceId" element={<Guard permKey="devices" element={<DeviceInfo />} />} />
            <Route path="/tunnels" element={<Guard permKey="tunnels" element={<Tunnels />} />} />
            <Route path="/tokens" element={<Guard permKey="tokens" element={<Tokens />} />} />
            <Route path="/getting-started" element={<Guard permKey="devices" element={<GettingStarted />} />} />
            <Route path="/path-labels" element={<Guard permKey="pathlabels" element={<PathLabels />} />} />
            <Route path="/path-selection-policy" element={<Guard permKey="mlpolicies" element={<PathSelectionPolicy />} />} />
            <Route path="/path-selection-policy/:id" element={<Guard permKey="mlpolicies" editor element={<PathSelectionPolicyEditor />} />} />
            <Route path="/qos" element={<Guard permKey="qospolicies" element={<QoS />} />} />
            <Route path="/qos/:id" element={<Guard permKey="qospolicies" editor element={<QoSEditor />} />} />
            <Route path="/link-monitors" element={<Guard permKey="linkmonitors" element={<LinkMonitors />} />} />
            <Route path="/device-templates" element={<Guard permKey="devicetemplates" element={<DeviceTemplates />} />} />
            <Route path="/application-identification" element={<Guard permKey="appidentifications" element={<ApplicationIdentification />} />} />
            <Route path="/ipsec-peering" element={<Guard permKey="peers" element={<IpsecPeering />} />} />
            <Route path="/ipsec-peering/:id" element={<Guard permKey="peers" editor element={<IpsecPeeringEditor />} />} />
            <Route path="/app-store" element={<Guard permKey="applications" element={<AppStore />} />} />
            <Route path="/firewall-policies" element={<Guard permKey="firewallpolicies" element={<FirewallPolicies />} />} />
            <Route path="/firewall-policies/:id" element={<Guard permKey="firewallpolicies" editor element={<FirewallPolicyEditor />} />} />
            <Route path="/high-availability" element={<Guard permKey="vrrp" element={<HighAvailability />} />} />
            <Route path="/high-availability/:id" element={<Guard permKey="vrrp" editor element={<HighAvailabilityEditor />} />} />
            <Route path="/ai-network-healing" element={<Guard permKey="devices" element={<NetworkHealing />} />} />
            <Route path="/dashboards/network" element={<Guard permKey="devices" element={<NetworkConnectivity />} />} />
            <Route path="/dashboards/world-map" element={<Guard permKey="devices" element={<WorldMapDashboard />} />} />
            <Route path="/dashboards/traffic" element={<Guard permKey="devices" element={<TrafficDashboard />} />} />
            <Route path="/dashboards/netflow" element={<Guard permKey="netflow" element={<Netflow />} />} />
            <Route path="/dashboards/network-analytics" element={<Guard permKey="devices" element={<NetworkAnalytics />} />} />
            <Route path="/app-diversions" element={<Guard permKey="appDiversions" element={<AppDiversions />} />} />
            <Route path="/vrfs" element={<Guard permKey="vrfs" element={<Vrfs />} />} />
            <Route path="/device-upgrade" element={<Guard permKey="devices" element={<DeviceUpgrade />} />} />
            <Route path="/troubleshoot/jobs" element={<Guard permKey="jobs" element={<Jobs />} />} />
            <Route path="/troubleshoot/notifications" element={<Guard permKey="notifications" element={<Notifications />} />} />
            <Route path="/about" element={<About />} />
          </Routes>
        </div>
        <Footer />
      </div>
    </div>
  );
}

export default App;