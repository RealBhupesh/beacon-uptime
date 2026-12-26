import { createContext, use } from "react";
import type { SessionUser } from "./api";

export const SessionContext = createContext<SessionUser>({ kind: "owner", name: "Owner", role: "admin" });

export function useSession(): SessionUser & { canEdit: boolean } {
  const user = use(SessionContext);
  return { ...user, canEdit: user.role === "admin" };
}
