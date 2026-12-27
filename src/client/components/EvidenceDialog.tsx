import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { X } from "lucide-react";
import { useEffect, useRef } from "react";
import { api, type CheckEvidence } from "../lib/api";
import { StatusPill } from "./StatusPill";

/** What a single check saw: the outcome, each assertion and the start of the response. */
export function EvidenceDialog({ siteId, resultId, onClose }: { siteId: number; resultId: number; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const evidence = useQuery({
    queryKey: ["evidence", siteId, resultId],
    queryFn: () => api<CheckEvidence>(`/api/sites/${siteId}/results/${resultId}`),
    staleTime: Infinity,
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const data = evidence.data;
  const assertions = data ? (JSON.parse(data.assertionsJson) as Array<{ passed: boolean; message: string }>) : [];

  return (
    <dialog ref={dialog} className="dialog" aria-labelledby="evidence-title" onCancel={(event) => {
      event.preventDefault();
      onClose();
    }}>
      <button className="icon-button dialog-close" onClick={onClose} aria-label="Close"><X size={17} /></button>
      <p className="eyebrow">Check result</p>
      <h2 id="evidence-title">{data?.checkName ?? "Loading…"}</h2>
      {evidence.error && <p className="form-error" role="alert">{evidence.error.message}</p>}
      {data && (
        <div className="evidence">
          <div className="status-row"><StatusPill status={data.state} /><span>{format(new Date(data.checkedAt), "PPP HH:mm:ss")}</span></div>
          <code>{data.method} {data.url}</code>
          <p>{data.message}</p>
          <p>{data.method === "TCP" ? "" : `HTTP ${data.statusCode ?? "—"} · `}{data.latencyMs} ms</p>
          {assertions.length > 0 && <ul>{assertions.map((assertion, index) => <li key={index} className={assertion.passed ? "passed" : "failed"}>{assertion.passed ? "Passed" : "Failed"}: {assertion.message}</li>)}</ul>}
          {data.excerpt
            ? <><strong>Start of the response</strong><pre tabIndex={0}>{data.excerpt}</pre><p>Credentials and secret-looking fields are removed.</p></>
            : <p>{data.method === "TCP" ? "No greeting was recorded." : "The response is only kept when a check does not pass."}</p>}
        </div>
      )}
    </dialog>
  );
}
