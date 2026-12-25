import { MutationCache, QueryCache, QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LoginPage } from "./components/LoginPage";
import { api, ApiError, isUnauthorized } from "./lib/api";
import { DashboardPage } from "./pages/DashboardPage";

const MonitorDetailPage = lazy(() =>
  import("./pages/MonitorDetailPage").then((module) => ({ default: module.MonitorDetailPage })),
);

const AlertsPage = lazy(() => import("./pages/AlertsPage").then((module) => ({ default: module.AlertsPage })));
const HeartbeatsPage = lazy(() =>
  import("./pages/HeartbeatsPage").then((module) => ({ default: module.HeartbeatsPage })),
);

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
    queryFn: () => api<{ authenticated: boolean }>("/api/auth/session"),
  });

  if (isUnauthorized(session.error)) {
    return (
      <LoginPage
        onLogin={async (password) => {
          await api("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) });
          await client.invalidateQueries({ queryKey: ["session"] });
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

  return (
    <BrowserRouter>
      <ErrorBoundary>
        <Suspense fallback={<div className="page-loading" role="status">Loading...</div>}>
          <Routes>
            <Route path="/" element={<DashboardPage onLogout={logOut} />} />
            <Route path="/heartbeats" element={<HeartbeatsPage onLogout={logOut} />} />
            <Route path="/alerts" element={<AlertsPage onLogout={logOut} />} />
            <Route path="/monitors/:id" element={<MonitorDetailPage />} />
            <Route path="*" element={
              <div className="page-message"><h1>Nothing here.</h1><p>This page does not exist.</p><Link className="button button-primary" to="/">Back to all sites</Link></div>
            } />
          </Routes>
        </Suspense>
      </ErrorBoundary>
    </BrowserRouter>
  );
}

export function App() {
  return <QueryClientProvider client={queryClient}><SessionRouter /></QueryClientProvider>;
}
