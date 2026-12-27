import { Activity, LogOut } from "lucide-react";
import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";

const pages = [
  { to: "/", label: "Overview" },
  { to: "/heartbeats", label: "Heartbeats" },
  { to: "/alerts", label: "Alerts" },
];

export function WorkspaceHeader({ onLogout, children }: { onLogout(): Promise<void>; children?: ReactNode }) {
  return (
    <header className="topbar workspace-topbar">
      <div className="brand-lockup"><span className="brand-mark"><Activity size={20} /></span><span>Beacon</span></div>
      <nav className="topbar-nav" aria-label="Workspace">
        {pages.map((page) => (
          <NavLink key={page.to} to={page.to} end className={({ isActive }) => (isActive ? "nav-active" : "")}>{page.label}</NavLink>
        ))}
      </nav>
      <div className="topbar-actions">
        {children}
        <button className="icon-button" onClick={onLogout} aria-label="Log out" title="Log out"><LogOut size={18} /></button>
      </div>
    </header>
  );
}
