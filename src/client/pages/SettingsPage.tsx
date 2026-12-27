import { WorkspaceHeader } from "../components/WorkspaceHeader";
import { ActivityPanel } from "../components/ActivityPanel";
import { ApiKeysPanel } from "../components/ApiKeysPanel";
import { BackupPanel } from "../components/BackupPanel";
import { PasswordForm } from "../components/PasswordForm";
import { TeamPanel } from "../components/TeamPanel";
import { SessionsPanel } from "../components/SessionsPanel";
import { TwoFactorPanel } from "../components/TwoFactorPanel";
import { useSession } from "../lib/session";

export function SettingsPage({ onLogout }: { onLogout(): Promise<void> }) {
  const { kind, name, role, canEdit } = useSession();
  return (
    <div className="app-shell">
      <WorkspaceHeader onLogout={onLogout} />
      <main className="dashboard">
        <section className="dashboard-heading">
          <div>
            <p className="eyebrow">Settings</p>
            <h1>People and access.</h1>
            <p>{kind === "owner" ? "You are signed in as the owner" : `You are signed in as ${name} (${role})`}.</p>
          </div>
        </section>
        <div className="settings-stack">
          {kind === "user" && <PasswordForm />}
          <TwoFactorPanel />
          <SessionsPanel />
          {canEdit && <><TeamPanel /><ApiKeysPanel /><BackupPanel /><ActivityPanel /></>}
        </div>
      </main>
    </div>
  );
}
