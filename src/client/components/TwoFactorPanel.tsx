import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { QrCode } from "./QrCode";

interface Status { enabled: boolean; available: boolean; recoveryCodesLeft: number; readable: boolean }
interface Setup { secret: string; uri: string }
type Action = "setup" | "enable" | "disable" | "recovery-codes";
interface Result { secret?: string; uri?: string; recoveryCodes?: string[] }

const FEW_CODES = 3;

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone(): void }) {
  const [copied, setCopied] = useState("");
  return (
    <div className="usage-note" role="status">
      <strong>Save these recovery codes now. They are not shown again.</strong>
      <p>Each one signs you in once without your phone. Keep them somewhere other than your phone, for example in a password manager.</p>
      <ul className="recovery-codes" aria-label="Recovery codes">{codes.map((code) => <li key={code}>{code}</li>)}</ul>
      <div className="builder-actions">
        <button type="button" className="button button-secondary" onClick={() => {
          navigator.clipboard.writeText(codes.join("\n")).then(
            () => setCopied("Copied."),
            () => setCopied("Copying did not work. Select the codes and copy them yourself."),
          );
        }}>Copy codes</button>
        <button type="button" className="button button-primary" onClick={onDone}>I have saved them</button>
      </div>
      {copied && <p>{copied}</p>}
    </div>
  );
}

export function TwoFactorPanel() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ["two-factor"], queryFn: () => api<Status>("/api/auth/two-factor") });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [change, setChange] = useState<"disable" | "recovery-codes" | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const clear = () => {
    setPassword("");
    setCode("");
    setSetup(null);
    setChange(null);
  };
  const send = useMutation({
    mutationFn: (action: Action) =>
      api<Result>(`/api/auth/two-factor/${action}`, { method: "POST", body: JSON.stringify({ password, code: action === "setup" ? undefined : code }) }),
    onSuccess: async (result, action) => {
      if (action === "setup") {
        setSetup({ secret: result.secret!, uri: result.uri! });
        return;
      }
      clear();
      setRecoveryCodes(result.recoveryCodes ?? null);
      await queryClient.invalidateQueries();
    },
  });
  const submit = (action: Action) => (event: FormEvent) => {
    event.preventDefault();
    send.mutate(action);
  };
  const cancel = () => {
    clear();
    send.reset();
  };

  const passwordField = (
    <label>Current password<input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
  );
  const error = (send.error ?? status.error) && <p className="form-error" role="alert">{(send.error ?? status.error)!.message}</p>;
  const data = status.data;

  return (
    <section className="builder-panel" aria-label="Two-factor sign-in">
      <p className="eyebrow">Two-factor sign-in{data && ` · ${data.enabled ? "On" : "Off"}`}</p>
      <h2>{data?.enabled ? "Your phone is part of signing in." : "Ask for a code from your phone."}</h2>
      {recoveryCodes && <RecoveryCodes codes={recoveryCodes} onDone={() => setRecoveryCodes(null)} />}

      {data && !data.enabled && !data.available && (
        <p className="panel-copy">This needs the ENCRYPTION_KEY secret on the Worker, because Beacon stores the authenticator secret only in encrypted form. Set it with <code>npx wrangler secret put ENCRYPTION_KEY</code>, then reload this page.</p>
      )}
      {data && !data.enabled && data.available && !setup && (
        <form className="builder-form" onSubmit={submit("setup")}>
          <p className="panel-copy">After your password, Beacon asks for 6 digits from an authenticator app such as Google Authenticator, 1Password or Aegis. A stolen password is then not enough to get in. API keys are not affected.</p>
          {passwordField}
          {error}
          <div className="builder-actions"><button className="button button-primary" disabled={send.isPending}>Set up two-factor sign-in</button></div>
        </form>
      )}
      {data && !data.enabled && setup && (
        <form className="builder-form" onSubmit={submit("enable")}>
          <p className="panel-copy">Scan this with your authenticator app, or enter the key by hand as a time-based code. Then type the 6 digits the app shows. It is not active until you do.</p>
          <div className="two-factor-setup">
            <QrCode text={setup.uri} label="QR code for your authenticator app" />
            <div className="builder-form">
              <label>Key for manual entry<input className="ping-address" readOnly value={setup.secret.match(/.{1,4}/g)!.join(" ")} onFocus={(event) => event.target.select()} /></label>
              <label>Code from the app<input required inputMode="numeric" autoComplete="one-time-code" maxLength={10} value={code} onChange={(event) => setCode(event.target.value)} /></label>
            </div>
          </div>
          <p className="panel-copy">Your other devices are signed out when you turn this on.</p>
          {error}
          <div className="builder-actions">
            <button type="button" className="button button-secondary" onClick={cancel}>Cancel</button>
            <button className="button button-primary" disabled={send.isPending}>Turn on</button>
          </div>
        </form>
      )}

      {data?.enabled && !recoveryCodes && !change && <>
        {!data.readable && <p className="form-error" role="alert">Beacon can no longer check codes from your app, because ENCRYPTION_KEY is missing or was changed. Restore the old key, or turn this off with a recovery code and set it up again.</p>}
        <p className={data.recoveryCodesLeft <= FEW_CODES ? "form-error" : "panel-copy"}>
          {data.recoveryCodesLeft} recovery {data.recoveryCodesLeft === 1 ? "code" : "codes"} left.{data.recoveryCodesLeft <= FEW_CODES && " Create new ones, so that losing your phone does not lock you out."}
        </p>
        <div className="builder-actions">
          <button className="button button-secondary" onClick={() => setChange("disable")}>Turn off</button>
          <button className="button button-primary" onClick={() => setChange("recovery-codes")}>New recovery codes</button>
        </div>
      </>}
      {data?.enabled && change && (
        <form className="builder-form" onSubmit={submit(change)}>
          <p className="panel-copy">{change === "disable" ? "Afterwards your password alone is enough to sign in." : "Your old recovery codes stop working."}</p>
          <div className="form-split">
            {passwordField}
            <label>Code from the app or a recovery code<input required autoComplete="one-time-code" autoCapitalize="none" spellCheck={false} maxLength={40} value={code} onChange={(event) => setCode(event.target.value)} /></label>
          </div>
          {error}
          <div className="builder-actions">
            <button type="button" className="button button-secondary" onClick={cancel}>Cancel</button>
            <button className="button button-primary" disabled={send.isPending}>{change === "disable" ? "Turn off two-factor sign-in" : "Create new recovery codes"}</button>
          </div>
        </form>
      )}
      {status.error && !data && error}
    </section>
  );
}
