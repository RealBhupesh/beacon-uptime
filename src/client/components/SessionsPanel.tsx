import { useMutation } from "@tanstack/react-query";
import { api } from "../lib/api";

export function SessionsPanel() {
  const revoke = useMutation({ mutationFn: () => api("/api/auth/sessions/revoke", { method: "POST" }) });
  return (
    <section className="builder-panel">
      <p className="eyebrow">Your devices</p>
      <h2>Sign out everywhere else.</h2>
      <p className="panel-copy">Ends every other session of your account, for example on a lost phone or a shared computer. This one stays signed in. API keys keep working.</p>
      {revoke.error && <p className="form-error" role="alert">{revoke.error.message}</p>}
      {revoke.isSuccess && <p className="test-result" role="status">All your other devices are signed out.</p>}
      <div className="builder-actions"><button className="button button-secondary" disabled={revoke.isPending} onClick={() => revoke.mutate()}>Sign out other devices</button></div>
    </section>
  );
}
