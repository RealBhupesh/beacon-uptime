import type { SiteDetailData } from "./api";

type Check = SiteDetailData["checks"][number];
type Assertion = { type: string; critical: boolean; [key: string]: unknown };

export const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

export const emptyCheckForm = {
  name: "",
  url: "https://",
  method: "GET",
  /** "keep" is offered only while editing a test that already has saved credentials. */
  authType: "none" as "keep" | "none" | "bearer" | "basic",
  token: "",
  username: "",
  password: "",
  headerName: "",
  headerValue: "",
  body: "",
  sandboxConfirmed: false,
  statusMin: 200,
  statusMax: 299,
  maxLatency: "",
  expectedText: "",
};

export type CheckForm = typeof emptyCheckForm;

function readAssertions(check: Check): Assertion[] {
  return JSON.parse(check.assertionsJson) as Assertion[];
}

export function checkToForm(check: Check): CheckForm {
  const assertions = readAssertions(check);
  const find = (type: string) => assertions.find((assertion) => assertion.type === type);
  return {
    ...emptyCheckForm,
    name: check.name,
    url: check.url,
    method: check.method,
    authType: check.credentialsConfigured ? "keep" : "none",
    body: check.body ?? "",
    sandboxConfirmed: !SAFE_METHODS.includes(check.method),
    statusMin: Number(find("status")?.min ?? 100),
    statusMax: Number(find("status")?.max ?? 599),
    maxLatency: String(find("latency")?.maxMs ?? ""),
    expectedText: String(find("text")?.value ?? ""),
  };
}

/** Settings the form cannot show, such as JSON assertions created through the API, are carried over. */
export function formToPayload(form: CheckForm, original?: Check) {
  const previous = original ? readAssertions(original) : [];
  const shown = ["status", "latency", "text"].map((type) => previous.find((assertion) => assertion.type === type));
  const [status, latency, text] = shown;
  const hasBody = !["GET", "HEAD"].includes(form.method) && form.body !== "";
  const credentials =
    form.authType === "keep"
      ? {}
      : {
          auth:
            form.authType === "bearer"
              ? { type: "bearer", token: form.token }
              : form.authType === "basic"
                ? { type: "basic", username: form.username, password: form.password }
                : { type: "none" },
          secretHeaders: form.headerName ? [{ name: form.headerName, value: form.headerValue }] : [],
        };
  return {
    name: form.name,
    url: form.url,
    method: form.method,
    ...credentials,
    headers: original ? (JSON.parse(original.headersJson) as unknown) : [],
    body: hasBody ? form.body : null,
    bodyType: hasBody ? (original?.bodyType ?? "json") : null,
    sandboxConfirmed: form.sandboxConfirmed,
    assertions: [
      { type: "status", min: form.statusMin, max: form.statusMax, critical: status?.critical ?? true },
      ...(form.maxLatency ? [{ type: "latency", maxMs: Number(form.maxLatency), critical: latency?.critical ?? false }] : []),
      ...(form.expectedText && form.method !== "HEAD"
        ? [{ type: "text", value: form.expectedText, critical: text?.critical ?? true }]
        : []),
      ...previous.filter((assertion) => !shown.includes(assertion)),
    ],
  };
}
