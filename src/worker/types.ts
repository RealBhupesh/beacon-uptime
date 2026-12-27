export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_PASSWORD_HASH: string;
  SESSION_SECRET: string;
  RESEND_API_KEY: string;
  ALERT_EMAIL: string;
  ALERT_FROM: string;
  ENCRYPTION_KEY?: string;
  MONITOR_QUEUE?: Queue<import("./services/scheduler").MonitorQueueMessage>;
  REGION_PROBE?: DurableObjectNamespace;
  BROWSER?: import("@cloudflare/playwright").BrowserWorker;
}
