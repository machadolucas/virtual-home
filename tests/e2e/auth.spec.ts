/**
 * The authentication boundary, end to end in a real browser against a real production build
 * (`docs/design-notes/auth-security-operations.md` §12.3).
 *
 * The unit suite proves `requireSession()` rejects forged, expired and revoked sessions. What only
 * a browser can prove is the part the household actually experiences: that signing in works from
 * the avatar buttons, that a private file needs the cookie, that "sign out others" really does
 * sign the other device out, and that a Home Assistant deep link survives the round trip through
 * the login page.
 *
 * Every context gets its own `x-forwarded-for` (see `fixtures.ts`): sign-in is rate limited to
 * 5/min per IP, and without that all of these would share one bucket.
 */
import { expect, test, type APIRequestContext, type BrowserContext } from "@playwright/test";
import sharp from "sharp";
import { E2E_USERS, e2eBaseUrl, login, nextClientIp, openContext } from "./fixtures";

/** Tests share one server, so they must not fight over state; they are ordered and independent. */
test.describe.configure({ mode: "serial" });

/** A real PNG, small but big enough that a web copy and a thumbnail get made. */
async function pngBytes(seed: number): Promise<Buffer> {
  return sharp({
    create: { width: 900, height: 600, channels: 3, background: { r: seed % 256, g: 120, b: 80 } },
  })
    .png()
    .toBuffer();
}

/** Upload a photo through the real endpoint and return its attachment URL. */
async function uploadPhoto(request: APIRequestContext, seed: number): Promise<string> {
  const res = await request.post("/api/upload", {
    multipart: {
      file: { name: `e2e-${seed}.png`, mimeType: "image/png", buffer: await pngBytes(seed) },
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = (await res.json()) as { id: string; url: string; hasWebCopy: boolean };
  expect(body.hasWebCopy).toBe(true);
  return body.url;
}

test("signing in from an avatar button lands on the protected home page", async ({ browser }) => {
  const context = await openContext(browser);
  const page = await context.newPage();
  try {
    await page.goto("/login");
    // Both household members are offered by name; nothing is hardcoded in the page.
    await expect(page.getByRole("button", { name: E2E_USERS.lucas.name })).toBeVisible();
    await expect(page.getByRole("button", { name: E2E_USERS.marja.name })).toBeVisible();

    await login(page, "lucas");
    await expect(page).toHaveURL(/\/today$/);
    await expect(page.getByRole("heading", { name: "Today", level: 1 })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a private attachment needs the session cookie", async ({ browser }) => {
  const signedIn = await openContext(browser);
  const anonymous = await openContext(browser);
  try {
    const page = await signedIn.newPage();
    await login(page, "lucas");

    // Distinct bytes per project: identical content would be deduplicated (200, not 201).
    const url = await uploadPhoto(
      signedIn.request,
      ["desktop", "phone", "webkit", "phone-webkit"].indexOf(test.info().project.name) + 1,
    );

    // With the cookie: the bytes, and a cache directive that keeps them out of shared caches.
    const ok = await signedIn.request.get(url);
    expect(ok.status()).toBe(200);
    expect(ok.headers()["cache-control"]).toContain("private");
    expect(ok.headers()["cache-control"]).not.toContain("public");
    expect(ok.headers()["x-content-type-options"]).toBe("nosniff");
    expect(ok.headers()["content-type"]).toBe("image/png");
    expect((await ok.body()).byteLength).toBeGreaterThan(0);

    // The ETag is content-addressed, so a conditional request is a 304 rather than a re-download.
    const etag = ok.headers()["etag"]!;
    const cached = await signedIn.request.get(url, { headers: { "if-none-match": etag } });
    expect(cached.status()).toBe(304);

    // Derivatives are reachable and are JPEG, whatever the original was.
    const web = await signedIn.request.get(`${url}?v=web`);
    expect(web.status()).toBe(200);
    expect(web.headers()["content-type"]).toBe("image/jpeg");

    // Without it: 401, and no bytes. This is the assertion that matters most in this file.
    const denied = await anonymous.request.get(url);
    expect(denied.status()).toBe(401);
    await expect(denied.json()).resolves.toEqual({ error: "unauthorized" });

    const deniedVariant = await anonymous.request.get(`${url}?v=thumb`);
    expect(deniedVariant.status()).toBe(401);
  } finally {
    await signedIn.close();
    await anonymous.close();
  }
});

test("the house-model API is closed without a session", async ({ browser }) => {
  const anonymous = await openContext(browser);
  const signedIn = await openContext(browser);
  try {
    for (const url of [
      "/api/house-model/fixture-house/status",
      "/api/house-model/fixture-house/manifest?v=deadbeef",
      "/api/house-model/fixture-house/assets/fixture-lower?v=deadbeef",
    ]) {
      const res = await anonymous.request.get(url);
      expect(res.status(), url).toBe(401);
    }

    // Signed in, the same discovery endpoint answers. Whether a package is installed depends on
    // whether the fixture has been generated, so the assertion is "not the auth boundary".
    const page = await signedIn.newPage();
    await login(page, "marja");
    const status = await signedIn.request.get("/api/house-model/fixture-house/status");
    expect(status.status()).not.toBe(401);
    expect(status.status()).toBeLessThan(500);
  } finally {
    await anonymous.close();
    await signedIn.close();
  }
});

test("the device list revokes one other fixture by ID and keeps session tokens out of the page", async ({ browser }) => {
  const account = await openContext(browser);
  const target = await browser.newContext({
    baseURL: e2eBaseUrl(), userAgent: "Virtual Home fixture spare tablet",
    extraHTTPHeaders: { "x-forwarded-for": nextClientIp() },
  });
  const neighbor = await openContext(browser);
  try {
    const page = await account.newPage();
    await login(page, "lucas");
    await login(await target.newPage(), "lucas");
    await login(await neighbor.newPage(), "marja");
    const endpoint = "/api/auth/get-session?disableCookieCache=true";
    const current = (await (await account.request.get(endpoint)).json()).session;
    const targetSession = (await (await target.request.get(endpoint)).json()).session;
    const security = await page.goto("/settings/security");
    const markup = await security!.text();
    expect(markup.includes(targetSession.token) || markup.includes(current.token)).toBe(false);
    const targetRow = page.getByRole("listitem").filter({ hasText: "Virtual Home fixture spare tablet" });
    await targetRow.getByRole("button", { name: /Sign out/ }).click();
    await expect(page.getByText("Device signed out", { exact: true })).toBeVisible();
    await expect(targetRow).toHaveCount(0);
    expect(await (await target.request.get(endpoint)).json()).toBeNull();
    expect((await (await account.request.get(endpoint)).json()).session.id).toBe(current.id);
    expect(await (await neighbor.request.get(endpoint)).json()).not.toBeNull();
  } finally {
    await Promise.all([account.close(), target.close(), neighbor.close()]);
  }
});

test("sign out stays on the account after a failed request and permits retry", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja");
  await page.route("**/api/auth/sign-out", (route) => route.fulfill({
    status: 503, contentType: "application/json", body: JSON.stringify({ message: "Fixture unavailable" }),
  }), { times: 1 });
  await page.getByRole("button", { name: /^Account: / }).first().click();
  const signOut = page.getByRole("button", { name: "Sign out", exact: true });
  await signOut.click();
  await expect(page.getByText("Could not confirm sign-out", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/today$/);
  await expect(signOut).toBeEnabled();
  await signOut.click();
  await expect(page).toHaveURL(/\/login/);
  expect(await (await page.request.get("/api/auth/get-session?disableCookieCache=true")).json()).toBeNull();
});

test("signing out closes a private view in another tab when the tablet returns to it", async ({ browser }) => {
  const tablet = await openContext(browser);
  try {
    const current = await tablet.newPage();
    await login(current, "marja");
    const mounted = await tablet.newPage();
    await mounted.goto("/documents?q=fixture");
    const documents = mounted.getByRole("heading", { name: "Documents", level: 1 });
    await expect(documents).toBeVisible();

    await current.bringToFront();
    await current.getByRole("button", { name: "Account: Marja" }).click();
    await current.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(current).toHaveURL(/\/login/);

    await mounted.bringToFront();
    await expect(mounted).toHaveURL(/\/login/);
    expect(new URL(mounted.url()).searchParams.get("next")).toBe("/documents?q=fixture");
    await expect(documents).toHaveCount(0);
    await expect(mounted.getByRole("button", { name: "Account: Marja" })).toHaveCount(0);
  } finally {
    await tablet.close();
  }
});

test("a mounted tablet view reloads under the new account after an unconfirmed interruption", async ({ browser }) => {
  const tablet = await openContext(browser);
  try {
    const current = await tablet.newPage();
    await login(current, "lucas");
    const mounted = await tablet.newPage();
    await mounted.goto("/documents?q=fixture");
    const originalAccount = mounted.getByRole("button", { name: "Account: Lucas" });
    await expect(originalAccount).toBeVisible();
    // This tab loses its connection during the sign-out. It can only confirm the account on return.
    await mounted.route("**/api/session/identity", (route) => route.abort("failed"));
    await current.bringToFront();
    await current.getByRole("button", { name: "Account: Lucas" }).click();
    await current.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(current).toHaveURL(/\/login/);
    await login(current, "marja");
    await expect(originalAccount).toBeVisible();

    await mounted.unroute("**/api/session/identity");
    await mounted.bringToFront();
    await mounted.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(mounted.getByRole("button", { name: "Account: Marja" })).toBeVisible();
    await expect(originalAccount).toHaveCount(0);
    await expect(mounted).toHaveURL(/\/documents\?q=fixture$/);
  } finally {
    await tablet.close();
  }
});

test("bulk sign-out retries after a network failure and closes a revoked tablet tab on return", async ({ browser }) => {
  const remote = await openContext(browser);
  const tablet = await openContext(browser);
  try {
    const mounted = await tablet.newPage();
    await login(mounted, "marja", { next: "/documents" });
    const admin = await remote.newPage();
    await login(admin, "marja", { next: "/settings/security" });
    const signOutOthers = admin.getByRole("button", { name: "Sign out others", exact: true });
    await admin.route("**/api/auth/revoke-other-sessions", (route) => route.abort("failed"), { times: 1 });
    await signOutOthers.click();
    await expect(admin.getByText("Could not confirm device sign-out", { exact: true })).toBeVisible();
    await expect(signOutOthers).toBeEnabled();
    await expect(mounted.getByRole("heading", { name: "Documents", level: 1 })).toBeVisible();

    await signOutOthers.click();
    await expect(admin.getByText("Other devices signed out", { exact: true })).toBeVisible();
    await mounted.bringToFront();
    await mounted.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(mounted).toHaveURL(/\/login/);
    await expect(mounted.getByRole("heading", { name: "Documents", level: 1 })).toHaveCount(0);
    await expect(admin.getByRole("heading", { name: "Security", level: 1 })).toBeVisible();
  } finally {
    await Promise.all([remote.close(), tablet.close()]);
  }
});

test("signing out other devices ends the other browser's session", async ({ browser }) => {
  const first = await openContext(browser);
  const second = await openContext(browser);
  try {
    const pageA = await first.newPage();
    await login(pageA, "lucas");

    // No backlog clean-up on purpose: by the time a later project runs this file the shared e2e
    // database holds well over 100 sessions for this user, which is exactly the case Better Auth's
    // own revokeOtherSessions missed (its 100-row list limit) and `buildAuthOptions()` now covers.
    const pageB = await second.newPage();
    await login(pageB, "lucas");

    // Both are live.
    await expect(pageB.getByRole("heading", { name: "Today", level: 1 })).toBeVisible();

    await pageA.goto("/settings/security");
    await expect(pageA.getByRole("heading", { name: "Security", level: 1 })).toBeVisible();
    // The list reads every session, so the device in hand is on it even past 100 rows (Better
    // Auth's own listSessions stopped at the first 100 and usually left it out).
    await expect(pageA.getByText("This device", { exact: true })).toBeVisible();
    await pageA.getByRole("button", { name: /Sign out (all )?other/ }).click();
    await expect(pageA.getByText("Other devices signed out")).toBeVisible();

    // The second browser's session row is gone *now*, not in 60 s: asked without the cookie
    // cache — which is exactly what `getFreshSession()` does — the server says there is no
    // session. The revoking device still has one.
    const revoked = await second.request.get("/api/auth/get-session?disableCookieCache=true");
    expect(revoked.status()).toBe(200);
    await expect(revoked.json()).resolves.toBeNull();

    const survivor = await first.request.get("/api/auth/get-session?disableCookieCache=true");
    expect(survivor.status()).toBe(200);
    expect(await survivor.json()).not.toBeNull();

    // The revoking device stays signed in — that is the whole point of "others".
    await pageA.reload();
    await expect(pageA.getByRole("heading", { name: "Security", level: 1 })).toBeVisible();
    await expect(pageA.getByText(/^1 active session for your account\./)).toBeVisible();

    // The signed-out browser still holds its session cookie and, for up to 60 s, a cookie-cache
    // snapshot that says it is signed in. Opening the Security page (which reads the session
    // fresh) must land on the sign-in form in one redirect, not bounce: `/login` checks with the
    // same fresh read, and the proxy never matches `/login`. This used to be recorded here as a
    // known ERR_TOO_MANY_REDIRECTS defect; it does not reproduce and is now asserted instead.
    const pageB2 = await second.newPage();
    const landed = await pageB2.goto("/settings/security");
    expect(landed?.status()).toBe(200);
    expect(new URL(pageB2.url()).pathname).toBe("/login");
    expect(new URL(pageB2.url()).searchParams.get("next")).toBe("/settings/security");
    let hops = 0;
    for (let request = landed?.request().redirectedFrom(); request; request = request.redirectedFrom()) hops += 1;
    expect(hops).toBe(1);
    await expect(pageB2.getByRole("button", { name: E2E_USERS.lucas.name })).toBeVisible();
    // Signing in again from there returns to the page that was asked for.
    await login(pageB2, "lucas", { next: "/settings/security" });
    await expect(pageB2.getByRole("heading", { name: "Security", level: 1 })).toBeVisible();
  } finally {
    await first.close();
    await second.close();
  }
});

test("changing the password retires the old one", async ({ browser }) => {
  const user = E2E_USERS.marja;
  const rotated = "e2e-marja-rotated-passphrase";

  const owner = await openContext(browser);
  try {
    const page = await owner.newPage();
    await login(page, user);
    await page.goto("/settings/security");

    await page.route("**/api/auth/change-password", route => route.abort("failed"), { times: 1 });
    await page.getByLabel("Current password", { exact: true }).fill(user.password);
    await page.getByLabel("New password", { exact: true }).fill(rotated);
    await page.getByLabel("Repeat new password", { exact: true }).fill(rotated);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "password change was confirmed" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Change password" })).toBeEnabled();
    await changePassword(page, user.password, rotated);

    // A fresh browser: the old password is refused with the deliberately generic message…
    const attacker = await openContext(browser);
    try {
      const stale = await attacker.newPage();
      await stale.goto("/login");
      await stale.getByRole("button", { name: user.name }).click();
      await stale.locator('input[name="password"]').fill(user.password);
      await stale.getByRole("button", { name: "Sign in", exact: true }).click();
      // By text, not by role: Next's route announcer is also `role="alert"`.
      await expect(stale.getByText("Wrong username or password")).toBeVisible();
      await expect(stale).toHaveURL(/\/login/);

      // …and the new one works.
      await stale.locator('input[name="password"]').fill(rotated);
      await stale.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(stale).toHaveURL(/\/today$/);
    } finally {
      await attacker.close();
    }

    // Put the seeded password back, so a rerun against a reused server still starts from a known
    // state (`reuseExistingServer` is on outside CI).
    await page.reload();
    await changePassword(page, rotated, user.password);
  } finally {
    await owner.close();
  }
});

async function changePassword(
  page: Awaited<ReturnType<BrowserContext["newPage"]>>,
  current: string,
  next: string,
): Promise<void> {
  // `exact` matters: "New password" is a substring of "Repeat new password".
  await page.getByLabel("Current password", { exact: true }).fill(current);
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("Repeat new password", { exact: true }).fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password changed")).toBeVisible();
}

test("a deep link survives the trip through the login page", async ({ browser }) => {
  const target = "/settings/household";
  const context = await openContext(browser);
  try {
    const page = await context.newPage();

    // This is the Home Assistant notification path: a link into the app while signed out.
    await page.goto(target);
    await expect(page).toHaveURL(`/login?next=${encodeURIComponent(target)}`);

    await login(page, "lucas", { next: target });
    await expect(page).toHaveURL(new RegExp(`${target}$`));
  } finally {
    await context.close();
  }
});

test("an off-site next param cannot bounce the browser off the origin", async ({ browser }) => {
  const context = await openContext(browser);
  try {
    const page = await context.newPage();
    await login(page, "lucas", { next: "https://evil.example/steal", expectPath: "/today" });
    await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/today$/);
  } finally {
    await context.close();
  }
});

test("the health endpoint is public and says nothing else", async ({ browser }) => {
  const anonymous = await openContext(browser);
  try {
    const res = await anonymous.request.get("/api/health");
    expect(res.status()).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ status: "ok" });
    expect(Object.keys(body)).toHaveLength(1);
    expect(res.headers()["cache-control"]).toContain("no-store");
  } finally {
    await anonymous.close();
  }
});

test("Quest phone pairing accepts the grouped headset code and confirms the reviewed request", async ({ page, request }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/quest" });
  const grant = await request.post("/api/auth/device/code", {
    headers: { origin: new URL(page.url()).origin, "x-forwarded-for": nextClientIp() },
    data: { client_id: "virtual-home-quest" },
  });
  expect(grant.status()).toBe(200);
  const { user_code: code } = await grant.json() as { user_code: string };
  const field = page.getByRole("textbox", { name: /eight letters or digits/ });
  await field.fill(code.slice(0, 4) + "  " + code.slice(4).toLowerCase());
  await expect(field).toHaveValue(code);

  // Loss of Wi-Fi during verification leaves the same code ready to retry.
  await page.route("**/api/auth/device?*", (route) => route.abort(), { times: 1 });
  await page.getByRole("button", { name: "Check code" }).click();
  await expect(page.getByRole("status")).toContainText("Your code is still here");
  await expect(field).toHaveValue(code);

  await page.getByRole("button", { name: "Check code" }).click();
  await expect(page.getByText(code.slice(0, 4) + " " + code.slice(4), { exact: true })).toBeVisible();
  const approval = page.waitForRequest((req) => new URL(req.url()).pathname === "/api/auth/device/approve");
  await page.getByRole("button", { name: "Approve Quest" }).click();
  expect((await approval).postDataJSON()).toEqual({ userCode: code });
  await expect(page.getByRole("status")).toContainText("Approved.");
});
