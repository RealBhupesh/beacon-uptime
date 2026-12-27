import { Activity, ArrowRight, LockKeyhole, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";

interface LoginPageProps {
  /** Answers codeRequired when the password is right and only the second factor is missing. */
  onLogin(password: string, username: string, code?: string): Promise<{ codeRequired?: boolean } | void>;
}

export function LoginPage({ onLogin }: LoginPageProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await (code === null ? onLogin(password, username.trim()) : onLogin(password, username.trim(), code.trim()));
      if (result?.codeRequired) setCode("");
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
          {code === null ? <>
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
          </> : <>
            <h2>Enter your code</h2>
            <p>Open your authenticator app and enter the 6 digits it shows for Beacon. If you do not have your phone, use one of your recovery codes.</p>
            <form onSubmit={submit}>
              <label htmlFor="code">Sign-in code</label>
              <input
                key="code"
                id="code"
                autoComplete="one-time-code"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={40}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                required
                autoFocus
              />
              {error && <p className="form-error" role="alert">{error}</p>}
              <button className="button button-primary button-wide" disabled={busy}>
                {busy ? "Checking..." : "Sign in"} <ArrowRight size={17} />
              </button>
              <button type="button" className="button button-secondary button-wide" onClick={() => {
                setCode(null);
                setPassword("");
                setError("");
              }}>Start again</button>
            </form>
          </>}
        </div>
      </section>
    </main>
  );
}
