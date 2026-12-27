import type { BrowserWorker, Locator, Page } from "@cloudflare/playwright";
import { redactSensitive } from "../domain/api-checks";
import {
  classifyJourneyFailure,
  isSandboxUrl,
  type JourneyLocator,
  type JourneyStep,
} from "../domain/journeys";

const JOURNEY_TIMEOUT_MS = 55_000;
/** D1 rows may be at most 2 MB. */
const MAX_SCREENSHOT_CHARS = 1_400_000;

export interface JourneyPage {
  navigate(url: string): Promise<void>;
  click(locator: JourneyLocator): Promise<void>;
  fill(locator: JourneyLocator, value: string): Promise<void>;
  select(locator: JourneyLocator, value: string): Promise<void>;
  waitFor(locator: JourneyLocator): Promise<void>;
  waitForUrl(value: string): Promise<void>;
  assertText(value: string): Promise<void>;
  assertVisible(locator: JourneyLocator): Promise<void>;
  assertUrl(value: string): Promise<void>;
  currentUrl?(): string;
  /** A picture with everything typed into the page covered, or null if it cannot be taken. */
  screenshot?(secrets: string[]): Promise<string | null>;
  close(): Promise<void>;
}

export interface ExecutableJourney {
  id: number;
  siteId: number;
  name: string;
  sandboxHosts: string[];
  steps: JourneyStep[];
  secrets: Record<string, string>;
}

export interface JourneyRunResult {
  journeyId: number;
  checkedAt: string;
  runKey: string;
  manual: boolean;
  state: "healthy" | "down" | "unknown";
  message: string;
  failedStep: number | null;
  durationMs: number;
  artifactUrl: string | null;
}

export interface JourneyRepository {
  recordJourneyResult(input: JourneyRunResult): Promise<boolean>;
  saveJourneyEvidence?(input: { journeyId: number; runKey: string; imageBase64: string; createdAt: string }): Promise<number>;
  createOperationalWarning(
    kind: string,
    message: string,
    siteId?: number | null,
    occurredAt?: string,
  ): Promise<void>;
}

interface BrowserRuntime {
  openPage(): Promise<JourneyPage>;
  now?: () => number;
}

async function executeStep(page: JourneyPage, step: JourneyStep, secrets: Record<string, string>) {
  switch (step.type) {
    case "navigate":
      return page.navigate(step.url);
    case "click":
      return page.click(step.locator);
    case "fill": {
      const value = step.secretKey ? secrets[step.secretKey] : step.value;
      if (value === undefined) throw new Error(`Missing secret value "${step.secretKey}"`);
      return page.fill(step.locator, value);
    }
    case "select":
      return page.select(step.locator, step.value);
    case "waitFor":
      return page.waitFor(step.locator);
    case "waitForUrl":
      return page.waitForUrl(step.value);
    case "assertText":
      return page.assertText(step.value);
    case "assertVisible":
      return page.assertVisible(step.locator);
    case "assertUrl":
      return page.assertUrl(step.value);
  }
}

export class JourneyRunner {
  constructor(
    private readonly repository: JourneyRepository,
    private readonly runtime: BrowserRuntime,
    private readonly timeoutMs = JOURNEY_TIMEOUT_MS,
  ) {}

  /** Evidence is a bonus: a page that cannot be photographed is still a failed journey. */
  private async capture(
    page: JourneyPage,
    journey: ExecutableJourney,
    options: { checkedAt: Date; runKey: string },
  ): Promise<string | null> {
    if (!page.screenshot || !this.repository.saveJourneyEvidence) return null;
    try {
      // Leaving the sandbox is itself a failure, and the page it led to is nobody's test data.
      const url = page.currentUrl?.();
      if (url && !isSandboxUrl(url, journey.sandboxHosts)) return null;
      const imageBase64 = await page.screenshot(Object.values(journey.secrets).filter(Boolean));
      if (!imageBase64 || imageBase64.length > MAX_SCREENSHOT_CHARS) return null;
      const id = await this.repository.saveJourneyEvidence({
        journeyId: journey.id,
        runKey: options.runKey,
        imageBase64,
        createdAt: options.checkedAt.toISOString(),
      });
      return `/api/evidence/${id}`;
    } catch (error) {
      console.error("Screenshot could not be saved", { journeyId: journey.id, error: String(error) });
      return null;
    }
  }

  async run(
    journey: ExecutableJourney,
    options: { checkedAt: Date; runKey: string; manual: boolean },
  ): Promise<JourneyRunResult> {
    const started = this.runtime.now?.() ?? Date.now();
    let page: JourneyPage | null = null;
    let failedStep: number | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      page = await this.runtime.openPage();
      await Promise.race([
        (async () => {
          for (let index = 0; index < journey.steps.length; index += 1) {
            failedStep = index;
            await executeStep(page!, journey.steps[index], journey.secrets);
            const url = page!.currentUrl?.();
            if (url && !isSandboxUrl(url, journey.sandboxHosts)) {
              throw new Error(`Journey left the sandbox for ${new URL(url).hostname || url}`);
            }
          }
        })(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Journey timed out")), this.timeoutMs);
        }),
      ]);
      failedStep = null;
      const result: JourneyRunResult = {
        journeyId: journey.id,
        checkedAt: options.checkedAt.toISOString(),
        runKey: options.runKey,
        manual: options.manual,
        state: "healthy",
        message: "Journey completed",
        failedStep: null,
        durationMs: Math.max(0, (this.runtime.now?.() ?? Date.now()) - started),
        artifactUrl: null,
      };
      await this.repository.recordJourneyResult(result);
      return result;
    } catch (error) {
      const failure = classifyJourneyFailure(error, page ? failedStep : null);
      const result: JourneyRunResult = {
        journeyId: journey.id,
        checkedAt: options.checkedAt.toISOString(),
        runKey: options.runKey,
        manual: options.manual,
        state: failure.state,
        // Playwright call logs quote the values passed to fill().
        message: redactSensitive(failure.message, Object.values(journey.secrets)).slice(0, 1000),
        failedStep: failure.failedStep,
        durationMs: Math.max(0, (this.runtime.now?.() ?? Date.now()) - started),
        artifactUrl: failure.operational || !page ? null : await this.capture(page, journey, options),
      };
      await this.repository.recordJourneyResult(result);
      if (failure.operational) {
        await this.repository.createOperationalWarning(
          "browser_run",
          failure.message,
          journey.siteId,
          options.checkedAt.toISOString(),
        );
      }
      return result;
    } finally {
      if (timeout) clearTimeout(timeout);
      await page?.close().catch(() => undefined);
    }
  }
}

function playwrightLocator(page: Page, locator: JourneyLocator): Locator {
  switch (locator.strategy) {
    case "role":
      return page.getByRole(locator.value as never, { name: locator.name });
    case "label":
      return page.getByLabel(locator.value);
    case "text":
      return page.getByText(locator.value);
    case "testId":
      return page.getByTestId(locator.value);
    case "css":
      return page.locator(locator.value);
  }
}

export async function openCloudflareJourneyPage(
  binding: BrowserWorker,
  sandboxHosts: string[],
): Promise<JourneyPage> {
  const { launch } = await import("@cloudflare/playwright");
  const browser = await launch(binding);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    // Embedded third-party frames (payment fields) are fine; the page itself must stay in the sandbox.
    await page.route("**/*", async (route) => {
      const request = route.request();
      const leaves =
        request.isNavigationRequest() &&
        request.frame() === page.mainFrame() &&
        !isSandboxUrl(request.url(), sandboxHosts);
      await (leaves ? route.abort("blockedbyclient") : route.continue());
    });
    return journeyPage(page, () => browser.close());
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

function journeyPage(page: Page, close: () => Promise<void>): JourneyPage {
  return {
    currentUrl: () => page.url(),
    navigate: async (url) => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
    },
    click: async (locator) => {
      await playwrightLocator(page, locator).click();
    },
    fill: async (locator, value) => {
      await playwrightLocator(page, locator).fill(value);
    },
    select: async (locator, value) => {
      await playwrightLocator(page, locator).selectOption(value);
    },
    waitFor: async (locator) => {
      await playwrightLocator(page, locator).waitFor({ state: "visible" });
    },
    waitForUrl: async (value) => {
      await page.waitForURL(value);
    },
    assertText: async (value) => {
      // The text may legitimately appear more than once, or also in a hidden element.
      await page.getByText(value).filter({ visible: true }).first().waitFor({ state: "visible" });
    },
    assertVisible: async (locator) => {
      await playwrightLocator(page, locator).waitFor({ state: "visible" });
    },
    assertUrl: async (value) => {
      if (!page.url().includes(value)) throw new Error(`Expected URL to include "${value}"`);
    },
    screenshot: async (secrets) => {
      // Form fields and embedded frames can hold what was typed; secrets can also be echoed as text.
      const mask = [
        page.locator(secrets.length > 0 ? "input, textarea, select, iframe" : "input[type=password], iframe"),
        ...secrets.map((secret) => page.getByText(secret)),
      ];
      const image = await page.screenshot({ type: "jpeg", quality: 50, timeout: 5_000, mask });
      return image.toString("base64");
    },
    close,
  };
}
