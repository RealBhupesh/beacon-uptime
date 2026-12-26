import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api } from "../lib/api";

export function PasswordForm() {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const save = useMutation({
    mutationFn: () => api("/api/auth/password", { method: "POST", body: JSON.stringify({ current, password }) }),
    onSuccess: () => {
      setCurrent("");
      setPassword("");
    },
  });
  return (
    <form className="builder-panel" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      save.mutate();
    }}>
      <p className="eyebrow">Your account</p>
      <h2>Change your password.</h2>
      <div className="form-split">
        <label>Current password<input type="password" autoComplete="current-password" required value={current} onChange={(event) => setCurrent(event.target.value)} /></label>
        <label>New password<input type="password" autoComplete="new-password" required minLength={12} value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      </div>
      <p className="panel-copy">Use at least 12 characters. Your other devices are signed out.</p>
      {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
      {save.isSuccess && <p className="test-result" role="status">Password changed.</p>}
      <div className="builder-actions"><button className="button button-primary" disabled={save.isPending}>Change password</button></div>
    </form>
  );
}
