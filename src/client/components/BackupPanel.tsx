import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download, Upload } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api";

interface ImportReport { created: Record<string, number>; notes: string[] }

const names: Record<string, [string, string]> = {
  sites: ["site", "sites"],
  checks: ["API test", "API tests"],
  journeys: ["journey", "journeys"],
  heartbeats: ["heartbeat", "heartbeats"],
  maintenance: ["maintenance window", "maintenance windows"],
  channels: ["alert channel", "alert channels"],
};

function describeImport(created: Record<string, number>): string {
  const parts = Object.entries(created).filter(([, count]) => count > 0).map(([key, count]) => `${count} ${names[key]?.[count === 1 ? 0 : 1] ?? key}`);
  return parts.length > 0 ? `Imported ${parts.join(", ")}.` : "Nothing new was imported.";
}

export function BackupPanel() {
  const queryClient = useQueryClient();
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [importPassphrase, setImportPassphrase] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const save = useMutation({
    mutationFn: () => api("/api/export", { method: "POST", body: JSON.stringify({ passphrase: exportPassphrase || undefined }) }),
    onSuccess: (backup) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `beacon-backup-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });
  const restore = useMutation({
    mutationFn: async () => {
      let backup: unknown;
      try {
        backup = JSON.parse(await file!.text());
      } catch {
        throw new Error("This file is not a Beacon backup");
      }
      return api<ImportReport>("/api/import", { method: "POST", body: JSON.stringify({ backup, passphrase: importPassphrase || undefined }) });
    },
    onSuccess: () => queryClient.invalidateQueries(),
  });

  return (
    <div className="settings-pair">
      <form className="builder-panel" onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}>
        <p className="eyebrow">Export</p>
        <h2>Keep a copy.</h2>
        <p className="panel-copy">Sites, tests, journeys, heartbeats, maintenance, alert channels and settings. History, team members and API keys are not included.</p>
        <label>Passphrase <span>optional</span><input type="password" autoComplete="new-password" minLength={12} value={exportPassphrase} onChange={(event) => setExportPassphrase(event.target.value)} /></label>
        <p className="panel-copy">With a passphrase, saved credentials and webhook addresses are included, encrypted. Without one you enter them again after importing.</p>
        {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
        <div className="builder-actions"><button className="button button-primary" disabled={save.isPending}><Download size={15} /> Download backup</button></div>
      </form>
      <form className="builder-panel" onSubmit={(event) => {
        event.preventDefault();
        restore.mutate();
      }}>
        <p className="eyebrow">Import</p>
        <h2>Bring it in.</h2>
        <p className="panel-copy">Adds the contents of a backup. Nothing you already have is changed, and sites with the same address are skipped.</p>
        <label>Backup file<input type="file" accept="application/json,.json" required onChange={(event) => setFile(event.target.files?.[0] ?? null)} /></label>
        <label>Passphrase <span>if the backup has one</span><input type="password" autoComplete="off" value={importPassphrase} onChange={(event) => setImportPassphrase(event.target.value)} /></label>
        {restore.error && <p className="form-error" role="alert">{restore.error.message}</p>}
        {restore.data && <div className="test-result" role="status">{describeImport(restore.data.created)}{restore.data.notes.length > 0 && <ul>{restore.data.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>}</div>}
        <div className="builder-actions"><button className="button button-primary" disabled={restore.isPending || !file}><Upload size={15} /> Import backup</button></div>
      </form>
    </div>
  );
}
