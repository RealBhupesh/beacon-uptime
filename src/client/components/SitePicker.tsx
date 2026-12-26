interface SitePickerProps {
  legend: string;
  sites: Array<{ id: number; name: string }>;
  selected: number[];
  onChange(ids: number[]): void;
}

export function SitePicker({ legend, sites, selected, onChange }: SitePickerProps) {
  return (
    <fieldset className="option-list">
      <legend>{legend}</legend>
      {sites.length === 0 && <p className="panel-copy">Add a site on the Overview page first.</p>}
      {sites.map((site) => (
        <label className="option" key={site.id}>
          <input
            type="checkbox"
            checked={selected.includes(site.id)}
            onChange={(event) => onChange(event.target.checked ? [...selected, site.id] : selected.filter((id) => id !== site.id))}
          />
          {site.name}
        </label>
      ))}
    </fieldset>
  );
}
