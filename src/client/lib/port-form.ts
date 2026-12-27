import type { SiteDetailData } from "./api";

export const emptyPortForm = { name: "", host: "", port: "", tls: false, expectText: "" };
export type PortForm = typeof emptyPortForm;

export function portToForm(check: Pick<SiteDetailData["checks"][number], "name" | "url" | "assertionsJson">): PortForm {
  const [, scheme = "tcp", host = "", port = ""] = /^(tcp|tls):\/\/(.+):(\d+)$/.exec(check.url) ?? [];
  const assertions = JSON.parse(check.assertionsJson) as Array<{ type: string; value?: unknown }>;
  const text = assertions.find((assertion) => assertion.type === "text")?.value;
  return { name: check.name, host, port, tls: scheme === "tls", expectText: String(text ?? "") };
}

export function portFormToPayload(form: PortForm) {
  return { name: form.name, host: form.host, port: Number(form.port), tls: form.tls, expectText: form.expectText || null };
}
