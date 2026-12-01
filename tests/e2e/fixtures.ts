/**
 * Shared e2e helpers: the seeded household accounts and the sign-in flow.
 *
 * `tests/e2e/start-server.ts` imports the credentials from here and provisions exactly these two
 * accounts, so the passwords live in one place. Nothing here imports Playwright at runtime (only
 * its types), which is what lets the server bootstrap reuse this module.
 *
 * These are throwaway passwords for a throwaway data directory on loopback. Real household
 * passwords never appear in this repository (CLAUDE.md rule 1).
 */
import { randomInt } from "node:crypto";
import type { Browser, BrowserContext, Page } from "@playwright/test";

export interface E2eUser {
  username: string;
  name: string;
  password: string;
  /** `#rrggbb`; the login avatars use it. */
  displayColor: string;
}

/**
 * Equipment the harness seeds **without** a placement, so tests can exercise "place something that
 * is not in the model yet". Named for the case that used to be impossible: fixtures that live
 * outdoors, where no room footprint contains them.
 *
 * There are several because placing one consumes it: the suite shares one harness database and
 * runs single-worker, so a test that saves a placement removes that row from every later test's
 * "Not placed yet" list. One name per test keeps them independent of order.
 */
export const E2E_PLACEABLE_NAMES = ["Yard lamp", "Eave spot", "Porch light", "Viewer test lamp"] as const;

/** The first of them, for tests that only need one. */
export const E2E_PLACEABLE_NAME = E2E_PLACEABLE_NAMES[0];

/** Separate shelves for verifying the destination reviewed on a receipt. */
export const E2E_RECEIPT_SHELVES = ["Fixture receipt shelf A", "Fixture receipt shelf B"] as const;

/**
 * One set of synthetic Home Assistant registry rows per Playwright project, so a spec that imports
 * and deletes "its" device on one project cannot take it away from the next. Keys are the project
 * names with `-` folded to `_`, because they become part of entity ids (`sensor.e2e_<key>_…`).
 * Adding a project to `playwright.config.ts` means adding its key here.
 */
export const E2E_HA_FIXTURE_KEYS = ["desktop", "phone", "webkit", "phone_webkit"] as const;

/** The `E2E_HA_FIXTURE_KEYS` entry for a Playwright project name. */
export function haFixtureKey(projectName: string): string {
  return projectName.replace(/-/g, "_");
}

export const E2E_USERS = {
  lucas: {
    username: "lucas",
    name: "Lucas",
    password: "e2e-lucas-passphrase",
    displayColor: "#3b6ea5",
  },
  marja: {
    username: "marja",
    name: "Marja",
    password: "e2e-marja-passphrase",
    displayColor: "#a5533b",
  },
} as const satisfies Record<string, E2eUser>;

export type E2eUserKey = keyof typeof E2E_USERS;

function resolveUser(who: E2eUserKey | E2eUser): E2eUser {
  return typeof who === "string" ? E2E_USERS[who] : who;
}

/**
 * A distinct, random client address per browser context.
 *
 * Sign-in is rate limited to 5 attempts per minute **per IP** (`buildAuthOptions`), and Better Auth
 * adds a default rule of its own — 3 requests per 10 s for `/sign-in`, `/sign-up`, `/change-password`
 * and `/change-email`, keyed by address **plus** path. Every request in this suite arrives from
 * 127.0.0.1, so without a per-context address a handful of tests would get 429s instead of
 * exercising what they are about. Better Auth reads the address from `x-forwarded-for`
 * (`advanced.ipAddress.ipAddressHeaders`), which is exactly what the reverse proxy sets in
 * production, so each context simply claims its own.
 *
 * Random, not a counter: Playwright runs each project in its own worker process, so a counter
 * restarts at 1 for the second project and hands out the very addresses the first one just used.
 * That is what made "changing the password retires the old one" fail on `phone` whenever both
 * projects ran in a single invocation — the two projects' four `/change-password` calls landed in
 * one 10 s window on one bucket (max 3), so the test's restore step was answered 429 and, this
 * file being `mode: "serial"`, the remaining tests never ran. Two runs a minute apart against a
 * reused server (`reuseExistingServer` is on outside CI) collided the same way.
 */
export function nextClientIp(): string {
  return `10.${randomInt(64, 128)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
}

export type E2eBrowser = "chromium" | "webkit";

/**
 * The browser engines this run may launch: `VH_E2E_BROWSERS`, a comma-separated list of
 * `chromium` and/or `webkit` (default: both). `playwright.config.ts` drops the projects of any
 * engine not listed, and specs that launch an engine of their own (route-audit's WebKit phone
 * audit) skip that part. `VH_E2E_BROWSERS=chromium` is how the suite runs on a memory-constrained
 * host, where Playwright's WebKit with WebGL is the heaviest thing in the run.
 */
export function e2eBrowsers(): ReadonlySet<E2eBrowser> {
  const raw = (process.env["VH_E2E_BROWSERS"] ?? "").trim().toLowerCase();
  if (raw === "" || raw === "all") return new Set<E2eBrowser>(["chromium", "webkit"]);
  const picked = raw.split(",").map((part) => part.trim()).filter(Boolean);
  for (const name of picked) {
    if (name !== "chromium" && name !== "webkit") {
      throw new Error(`VH_E2E_BROWSERS: unknown browser "${name}" (use chromium, webkit or all)`);
    }
  }
  return new Set(picked as E2eBrowser[]);
}

/** The skip reason when a spec would launch an engine `VH_E2E_BROWSERS` excludes; grep for it. */
export const BROWSER_EXCLUDED = "browser engine excluded by VH_E2E_BROWSERS";

/** Where `start-server.ts` put the app; the same expression `playwright.config.ts` uses. */
export function e2eBaseUrl(): string {
  return `http://localhost:${Number(process.env["VH_E2E_PORT"] ?? 3011)}`;
}

/**
 * A context with its own cookie jar and its own rate-limit bucket.
 *
 * `browser.newContext()` does not inherit the config's `use` options, so `baseURL` is passed
 * explicitly. That also means these contexts are viewport-neutral: the auth behaviour under test
 * is identical on both projects, and the phone project exercises the same assertions.
 */
export async function openContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({
    baseURL: e2eBaseUrl(),
    extraHTTPHeaders: { "x-forwarded-for": nextClientIp() },
  });
}

export interface LoginOptions {
  /** Start at `/login?next=…` instead of `/login`, the way a deep link does. */
  next?: string;
  /** Where the app is expected to land afterwards. Defaults to `next ?? "/today"`. */
  expectPath?: string;
}

/**
 * Sign `who` in through the real login page: pick the avatar, type the password, submit.
 *
 * The avatar buttons are the primary path (`docs/design-notes/auth-security-operations.md` §3.7);
 * they set the hidden `username` field, which is why only the password is typed here.
 */
export async function login(
  page: Page,
  who: E2eUserKey | E2eUser,
  options: LoginOptions = {},
): Promise<void> {
  const user = resolveUser(who);
  const target = options.next
    ? `/login?next=${encodeURIComponent(options.next)}`
    : "/login";
  await page.goto(target);

  await page.getByRole("button", { name: user.name }).click();
  await page.locator('input[name="password"]').fill(user.password);
  // `exact`: the page also offers "Sign in as someone else".
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  // The form does a full navigation on success, so the cookie is present on the very first
  // server render of the destination.
  const expected = options.expectPath ?? options.next ?? "/today";
  await page.waitForURL((url) => url.pathname === expected.split("?")[0], { timeout: 20_000 });
}

/** Sign in and hand back the page plus its context, for tests that need two live sessions. */
export async function loggedIn(
  browser: Browser,
  who: E2eUserKey | E2eUser,
  options: LoginOptions = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await openContext(browser);
  const page = await context.newPage();
  await login(page, who, options);
  return { context, page };
}
