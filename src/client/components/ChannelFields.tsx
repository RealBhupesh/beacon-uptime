import { channelKinds, type ChannelKind } from "../lib/channel-kinds";

export interface ChannelValues {
  url: string;
  secret: string;
  chatId: string;
  region: "us" | "eu";
}

interface ChannelFieldsProps {
  kind: ChannelKind;
  values: ChannelValues;
  editing: boolean;
  /** The region was changed, which only works together with the key. */
  regionChanged: boolean;
  onChange(change: Partial<ChannelValues>): void;
}

export function ChannelFields({ kind, values, editing, regionChanged, onChange }: ChannelFieldsProps) {
  const { fields, note } = channelKinds[kind];
  // Saved values are replaced together, never one by one, because the others are not shown.
  const replacing = !editing || regionChanged || fields.some((field) => values[field.key] !== "");
  return (
    <>
      {fields.map((field) => (
        <div className="channel-field" key={`${kind}-${field.key}`}>
          <label>
            {field.label} {field.optional && <span>optional</span>}
            <input
              type={field.secret ? "password" : field.key === "url" ? "url" : "text"}
              value={values[field.key]}
              onChange={(event) => onChange({ [field.key]: event.target.value })}
              required={replacing && !field.optional}
              maxLength={field.maxLength}
              autoComplete={field.secret ? "new-password" : "off"}
              placeholder={editing ? "Leave blank to keep what is saved" : field.placeholder}
              aria-describedby={`channel-${field.key}-help`}
            />
          </label>
          <p className="panel-copy" id={`channel-${field.key}-help`}>{field.help}</p>
        </div>
      ))}
      {kind === "pagerduty" && (
        <div className="channel-field">
          <label>
            Service region
            <select value={values.region} onChange={(event) => onChange({ region: event.target.value as ChannelValues["region"] })} aria-describedby="channel-region-help">
              <option value="us">United States</option>
              <option value="eu">Europe</option>
            </select>
          </label>
          <p className="panel-copy" id="channel-region-help">Choose Europe if your PagerDuty address ends in eu.pagerduty.com.</p>
        </div>
      )}
      {note && <p className="panel-copy">{note}</p>}
      <p className="panel-copy">
        {editing && (fields.length > 1 || kind === "pagerduty")
          ? "Saved values are encrypted and not shown. To change one, enter all of them again."
          : "Beacon encrypts what you enter here and does not show it again."}
      </p>
    </>
  );
}
