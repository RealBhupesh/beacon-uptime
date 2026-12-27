import { useInfiniteQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { api } from "../lib/api";

interface Entry { id: number; occurredAt: string; actor: string; action: string; target: string | null }
const PAGE = 50;

export function ActivityPanel() {
  const activity = useInfiniteQuery({
    queryKey: ["activity"],
    queryFn: ({ pageParam }) => api<{ entries: Entry[] }>(`/api/access/activity${pageParam ? `?before=${pageParam}` : ""}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.entries.length === PAGE ? last.entries.at(-1)!.id : undefined),
  });
  const entries = activity.data?.pages.flatMap((page) => page.entries) ?? [];
  return (
    <section className="history-panel">
      <div className="panel-heading"><div><p className="eyebrow">Activity</p><h2>Who changed what</h2></div><span>Kept for 90 days</span></div>
      <div className="table-wrap"><table><thead><tr><th>Time</th><th>Who</th><th>What</th></tr></thead><tbody>
        {entries.map((entry) => <tr key={entry.id}><td>{format(new Date(entry.occurredAt), "MMM d, HH:mm")}</td><td>{entry.actor}</td><td>{entry.action}{entry.target ? `: ${entry.target}` : ""}</td></tr>)}
      </tbody></table></div>
      {activity.data && entries.length === 0 && <div className="compact-empty"><strong>Nothing yet</strong></div>}
      {activity.error && <p className="form-error" role="alert">{activity.error.message}</p>}
      {activity.hasNextPage && <div className="load-more"><button className="button button-secondary" disabled={activity.isFetchingNextPage} onClick={() => activity.fetchNextPage()}>Show older</button></div>}
    </section>
  );
}
