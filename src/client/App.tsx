import { MutationCache, QueryCache, QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LoginPage } from "./components/LoginPage";
import { api, ApiError, isUnauthorized, type SessionUser } from "./lib/api";
import { SessionContext } from "./lib/session";
import { DashboardPage } from "./pages/DashboardPage";

const MonitorDetailPage = lazy(() =>
  import("./pages/MonitorDetailPage").then((module) => ({ default: module.MonitorDetailPage })),
);

const AlertsPage = lazy(() => import("./pages/AlertsPage").then((module) => ({ default: module.AlertsPage })));
const HeartbeatsPage = lazy(() =>
  import("./pages/HeartbeatsPage").then((module) => ({ default: module.HeartbeatsPage })),
);

const MaintenancePage = lazy(() =>
  import("./pages/MaintenancePage").then((module) => ({ default: module.MaintenancePage })),
);
const ReportsPage = lazy(() => import("./pages/ReportsPage").then((module) => ({ default: module.ReportsPage })));
const StatusSettingsPage = lazy(() =>
  import("./pages/StatusSettingsPage").then((module) => ({ default: module.StatusSettingsPage })),
);
const SettingsPage = lazy(() => import("./pages/SettingsPage").then((module) => ({ default: module.SettingsPage })));
const StatusPage = lazy(() => import("./pages/StatusPage").then((module) => ({ default: module.StatusPage })));

const OWNER: SessionUser = { kind: "owner", name: "Owner", role: "admin" };

async function logOut() {
  await api("/api/auth/logout", { method: "POST" });
  window.location.assign("/");
}

/** An expired session surfaces as a 401 on any request; re-checking the session shows the login page. */
function onRequestError(error: unknown) {
  if (isUnauthorized(error)) void queryClient.invalidateQueries({ queryKey: ["session"] });
}

const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (query.queryKey[0] !== "session") onRequestError(error);
    },
  }),
  mutationCache: new MutationCache({ onError: onRequestError }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (failures, error) => failures < 2 && !(error instanceof ApiError && error.status < 500),
    },
  },
});

function SessionRouter() {
  const client = useQueryClient();
  const session = useQuery({
    queryKey: ["session"],
    queryFn: () => api<{ authenticated: boolean; user?: SessionUser }>("/api/auth/session"),
  });

  if (isUnauthorized(session.error)) {
    return (
      <LoginPage
        onLogin={async (password, username, code) => {
          const result = await api<{ codeRequired?: boolean }>("/api/auth/login", {
            method: "POST",
            body: JSON.stringify({ password, username: username || undefined, code }),
          });
          if (!result.codeRequired) await client.invalidateQueries({ queryKey: ["session"] });
          return result;
        }}
      />
    );
  }
  if (session.isPending) return <div className="page-loading" role="status">Opening control room...</div>;
  // A failed background refresh keeps the current view; only a failed first load blocks the app.
  if (!session.data) {
    return (
      <div className="page-message" role="alert">
        <h1>Beacon is unavailable.</h1>
        <p>{session.error?.message}</p>
        <button className="button button-primary" onClick={() => void session.refetch()}>Try again</button>
      </div>
    );
  }

  const user = session.data.user ?? OWNER;
  return (
    <SessionContext value={user}>
      <div data-role={user.role}>
        <Suspense fallback={<div className="page-loading" role="status">Loading...</div>}>
          <Routes>
            <Route path="/" element={<DashboardPage onLogout={logOut} />} />
            <Route path="/heartbeats" element={<HeartbeatsPage onLogout={logOut} />} />
            <Route path="/alerts" element={<AlertsPage onLogout={logOut} />} />
            <Route path="/maintenance" element={<MaintenancePage onLogout={logOut} />} />
            <Route path="/reports" element={<ReportsPage onLogout={logOut} />} />
            <Route path="/status-page" element={<StatusSettingsPage onLogout={logOut} />} />
            <Route path="/settings" element={<SettingsPage onLogout={logOut} />} />
            <Route path="/monitors/:id" element={<MonitorDetailPage />} />
            <Route path="*" element={
              <div className="page-message"><h1>Nothing here.</h1><p>This page does not exist.</p><Link className="button button-primary" to="/">Back to all sites</Link></div>
            } />
          </Routes>
        </Suspense>
      </div>
    </SessionContext>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ErrorBoundary>
          <Suspense fallback={<div className="page-loading" role="status">Loading...</div>}>
            <Routes>
              {/* Public: visitors have no session, so this must not go through the sign-in check. */}
              <Route path="/status" element={<StatusPage />} />
              <Route path="*" element={<SessionRouter />} />
            </Routes>
          </Suspense>
        </ErrorBoundary>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
