export function SiteLabels({ labels, note }: { labels: string[]; note?: string }) {
  if (labels.length === 0 && !note) return null;
  return (
    <div className="site-labels">
      {labels.map((label) => <span className="site-label" key={label}>{label}</span>)}
      {note && <span className="site-note">{note}</span>}
    </div>
  );
}
