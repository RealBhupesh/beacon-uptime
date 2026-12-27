import { Radar, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SiteInput } from "../lib/api";
import { parseLabels } from "../lib/site-filter";
import { OrganizeFields } from "./OrganizeFields";

interface SiteDialogProps {
  busy?: boolean;
  error?: string;
  onClose(): void;
  onSubmit(input: SiteInput): void;
}

const emptySite: SiteInput = {
  name: "",
  primaryUrl: "https://",
  certificateWarningDays: 14,
  sandboxHosts: [],
  discoveryEnabled: true,
  checkIntervalMinutes: 1,
};

export function SiteDialog({ busy, error, onClose, onSubmit }: SiteDialogProps) {
  const [value, setValue] = useState(emptySite);
  const [labels, setLabels] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);

  // showModal provides focus trapping, focus restoration and Escape handling.
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit({ ...value, labels: parseLabels(labels) });
  }

  return (
    <dialog
      ref={dialog}
      className="dialog"
      aria-labelledby="site-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
        <button className="icon-button dialog-close" type="button" onClick={onClose} disabled={busy} aria-label="Close dialog"><X /></button>
        <p className="eyebrow">New site</p>
        <h2 id="site-dialog-title">Map the surface.</h2>
        <p>Beacon checks the primary URL immediately, then safely discovers public endpoints without submitting forms or mutating data.</p>
        <form onSubmit={submit} className="monitor-form">
          <label>
            Display name
            <input autoFocus value={value.name} onChange={(event) => setValue({ ...value, name: event.target.value })} required maxLength={80} placeholder="Acme Storefront" />
          </label>
          <label>
            Website address
            <input type="url" value={value.primaryUrl} onChange={(event) => setValue({ ...value, primaryUrl: event.target.value })} required />
          </label>
          <label>
            TLS warning threshold
            <div className="input-suffix">
              <input type="number" min={1} max={90} value={value.certificateWarningDays} onChange={(event) => setValue({ ...value, certificateWarningDays: Number(event.target.value) })} />
              <span>days</span>
            </div>
          </label>
          <OrganizeFields labels={labels} interval={value.checkIntervalMinutes ?? 1} onLabels={setLabels} onInterval={(checkIntervalMinutes) => setValue({ ...value, checkIntervalMinutes })} />
          <label className="check-line">
            <input type="checkbox" checked={value.discoveryEnabled} onChange={(event) => setValue({ ...value, discoveryEnabled: event.target.checked })} />
            <span><strong>Discover public endpoints</strong><small>Read-only, same-origin GET/HEAD/OPTIONS checks.</small></span>
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="dialog-actions dialog-actions-end">
            <button className="button button-primary" disabled={busy}><Radar size={16} /> {busy ? "Checking the site…" : "Save site and scan"}</button>
          </div>
        </form>
    </dialog>
  );
}

