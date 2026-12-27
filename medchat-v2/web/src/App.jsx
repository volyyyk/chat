/**
 * MedChat Web App
 */
import React, { Suspense, lazy, useEffect } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import Layout from './components/Layout';
import { startTraceSync } from './services/traceSync';

// Страницы грузятся по требованию: стартовый чанк — оболочка и вход, а
// тяжёлый чат (olm/ratchet/tweetnacl) приезжает только при открытии.
const LoginPage = lazy(() => import('./pages/LoginPage'));
const RegisterPage = lazy(() => import('./pages/RegisterPage'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const ChatsPage = lazy(() => import('./pages/ChatsPage'));
const ChatPage = lazy(() => import('./pages/ChatPage'));
const FilesPage = lazy(() => import('./pages/FilesPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const GuestConnectPage = lazy(() => import('./pages/GuestConnectPage'));
const VkCallbackPage = lazy(() => import('./pages/VkCallbackPage'));
const DoctorReviewPage = lazy(() => import('./pages/DoctorReviewPage'));
const ClinicInvitesPage = lazy(() => import('./pages/ClinicInvitesPage'));
const DiagnosticsPage = lazy(() => import('./pages/DiagnosticsPage'));
const DevicePairingPage = lazy(() => import('./pages/DevicePairingPage'));
const TransferPage = lazy(() => import('./pages/TransferPage'));
const AppointmentsPage = lazy(() => import('./pages/AppointmentsPage'));
const BalancePage = lazy(() => import('./pages/BalancePage'));
const AiToolsPage = lazy(() => import('./pages/AiToolsPage'));
const VitalsPage = lazy(() => import('./pages/VitalsPage'));
const WaitingRoomPage = lazy(() => import('./pages/WaitingRoomPage'));
const InsurancePage = lazy(() => import('./pages/InsurancePage'));

function Protected({ children }) {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();
  if (isLoading) return <div className="page-loading">Загрузка...</div>;
  if (!isAuthenticated) {
    const next = location.pathname + location.search;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <Layout>{children}</Layout>;
}

function AppRoutes() {
  const { isAuthenticated, isLoading, user } = useAuth();
  useEffect(() => {
    const sync = startTraceSync();
    if (isAuthenticated) sync.flush().catch(() => {});
  }, [isAuthenticated]);
  return (
    <Suspense fallback={<div className="page-loading">Загрузка...</div>}>
      <Routes>
        <Route path="/login" element={isAuthenticated && !isLoading ? <Navigate to="/" replace /> : <LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/" element={<Protected><DashboardPage /></Protected>} />
        <Route path="/chats" element={<Protected><ChatsPage /></Protected>} />
        <Route path="/chats/:chatId" element={<Protected><ChatPage /></Protected>} />
        <Route path="/files" element={<Protected><FilesPage /></Protected>} />
        <Route path="/settings" element={<Protected><SettingsPage /></Protected>} />
        <Route path="/doctor-review" element={<Protected><DoctorReviewPage /></Protected>} />
        <Route path="/clinic-invites" element={<Protected><ClinicInvitesPage /></Protected>} />
        <Route path="/diagnostics" element={<Protected><DiagnosticsPage /></Protected>} />
        <Route path="/settings/pairing" element={<Protected><DevicePairingPage /></Protected>} />
        <Route path="/settings/pair/:pairingId" element={<Protected><DevicePairingPage /></Protected>} />
        <Route path="/appointments" element={<Protected><AppointmentsPage /></Protected>} />
        <Route path="/balance" element={<Protected><BalancePage role={user?.role} /></Protected>} />
        <Route path="/ai-tools" element={<Protected><AiToolsPage /></Protected>} />
        <Route path="/vitals" element={<Protected><VitalsPage /></Protected>} />
        <Route path="/waiting-room" element={<Protected><WaitingRoomPage /></Protected>} />
        <Route path="/insurance" element={<Protected><InsurancePage /></Protected>} />
        <Route path="/connect" element={<GuestConnectPage />} />
        <Route path="/transfer" element={<TransferPage />} />
        <Route path="/vk-callback" element={<VkCallbackPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </ThemeProvider>
  );
}
