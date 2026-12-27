import { Activity, ArrowRight, LockKeyhole, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";

interface LoginPageProps {
  onLogin(password: string, username: string): Promise<void>;
}

export function LoginPage({ onLogin }: LoginPageProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await onLogin(password, username.trim());
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : "Unable to sign in");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-intro">
        <div className="brand-lockup">
          <span className="brand-mark"><Activity size={22} /></span>
          <span>Beacon</span>
        </div>
        <div className="login-copy-block">
          <p className="eyebrow">Private uptime infrastructure</p>
          <h1>Every endpoint.<br />Always in view.</h1>
          <p className="login-copy">
            One-minute checks, immediate incident email, and thirty days of history in one calm control surface.
          </p>
        </div>
        <div className="login-proof">
          <span><ShieldCheck size={16} /> Private by default</span>
          <span>Up to 10 monitors</span>
          <span>60 checks / hour</span>
        </div>
      </section>

      <section className="login-panel">
        <div className="login-card">
          <span className="login-icon"><LockKeyhole size={21} /></span>
          <p className="eyebrow">Secure workspace</p>
          <h2>Welcome back</h2>
          <p>Team members sign in with their username. The owner needs only the password.</p>
          <form onSubmit={submit}>
            <label htmlFor="username">Username <span>leave empty if you are the owner</span></label>
            <input
              id="username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              autoFocus
            />
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="button button-primary button-wide" disabled={busy}>
              {busy ? "Authenticating..." : "Enter control room"} <ArrowRight size={17} />
            </button>
          </form>
        </div>
      </section>
    </main>
  );
}
