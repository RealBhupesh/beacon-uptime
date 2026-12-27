import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { badgeSnippets } from "../lib/badges";

interface BadgesPanelProps {
  published: boolean;
  title: string;
  sites: Array<{ id: number; name: string; visible: boolean; badgeKey?: string | null }>;
}

export function BadgesPanel({ published, title, sites }: BadgesPanelProps) {
  const [selected, setSelected] = useState("overall");
  const [show, setShow] = useState<"status" | "uptime">("status");
  const options = sites.flatMap((site) => (site.visible && site.badgeKey ? [{ key: site.badgeKey, name: site.name }] : []));
  // A site can be taken off the page while its badge is selected here.
  const subject = options.find((option) => option.key === selected) ?? { key: "overall", name: title };
  const snippets = badgeSnippets(location.origin, subject.key, subject.name, show);

  return (
    <section className="builder-panel status-extras">
      <p className="eyebrow">Badges</p>
      <h2>Show it elsewhere.</h2>
      <p className="panel-copy">A small image for a website or README that links to your status page.</p>
      {!published && <p className="panel-copy">Publish the page first. Badges answer only while it is public.</p>}
      {published && (
        <>
          <div className="form-split">
            <label>Badge for<select value={subject.key} onChange={(event) => setSelected(event.target.value)}>
              <option value="overall">The whole page</option>
              {options.map((option) => <option key={option.key} value={option.key}>{option.name}</option>)}
            </select></label>
            <label>Shows<select value={show} onChange={(event) => setShow(event.target.value as typeof show)}>
              <option value="status">Current status</option>
              <option value="uptime">Uptime, last 30 days</option>
            </select></label>
          </div>
          <img className="badge-preview" src={snippets.path} alt="Badge preview" />
          <Snippet label="HTML" text={snippets.html} />
          <Snippet label="Markdown" text={snippets.markdown} />
        </>
      )}
    </section>
  );
}

function Snippet({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState("");
  const done = copied === text;
  async function copy() {
    // Clipboard access can be refused; the text is on screen and can be selected by hand.
    if (await navigator.clipboard?.writeText(text).then(() => true, () => false)) setCopied(text);
  }
  return (
    <div className="snippet">
      <label>{label}<textarea readOnly rows={5} value={text} onFocus={(event) => event.target.select()} /></label>
      <button type="button" className="button button-secondary" onClick={() => void copy()}>{done ? <Check size={14} /> : <Copy size={14} />} {done ? "Copied" : `Copy ${label}`}</button>
      <span className="sr-only" role="status">{done ? `${label} copied` : ""}</span>
    </div>
  );
}
