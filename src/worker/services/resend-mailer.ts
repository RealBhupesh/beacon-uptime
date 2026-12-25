export class ResendMailer {
  private readonly recipients: string[];

  constructor(
    private readonly apiKey: string,
    to: string,
    private readonly from: string,
    private readonly fetcher: (input: string, init: RequestInit) => Promise<Response> = (input, init) =>
      fetch(input, init),
  ) {
    this.recipients = (to ?? "").split(",").map((address) => address.trim()).filter(Boolean);
  }

  async send(
    payload: { subject: string; text: string },
    options: { idempotencyKey: string },
  ): Promise<{ ok: boolean; status: number; error?: string }> {
    if (!this.apiKey || !this.from || this.recipients.length === 0) {
      return { ok: false, status: 400, error: "Email delivery is not configured" };
    }
    const response = await this.fetcher("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        "idempotency-key": options.idempotencyKey,
      },
      body: JSON.stringify({
        from: this.from,
        to: this.recipients,
        subject: payload.subject.replace(/[\r\n]+/g, " "),
        text: payload.text,
      }),
    });
    const text = await response.text();
    return response.ok
      ? { ok: true, status: response.status }
      : { ok: false, status: response.status, error: text.slice(0, 500) };
  }
}
