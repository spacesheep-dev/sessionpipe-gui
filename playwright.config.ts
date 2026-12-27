// SPDX-License-Identifier: Apache-2.0
// End-to-end suite: a built server (node scripts/build.mjs + vite build) started with
// demo mode on a fresh state dir, driven through Chromium on a desktop and a phone, and at
// the iPhone Duo's shapes through Chromium and WebKit (WKWebView's engine).
// Port 7311 is ours alone; 7373 may be a person's running instance and is never used.
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// SPGUI_E2E_PORT / SPGUI_E2E_TLS_PORT move both when another run holds the defaults.
export const E2E_PORT = Number(process.env.SPGUI_E2E_PORT ?? 7311);
export const E2E_BASE = `http://127.0.0.1:${E2E_PORT}`;
/** A second instance in TLS mode (dual-protocol port, rp id localhost) for tls.spec.ts. */
export const E2E_TLS_PORT = Number(process.env.SPGUI_E2E_TLS_PORT ?? 7312);
export const E2E_TLS_BASE = `https://localhost:${E2E_TLS_PORT}`;

/** Every spec but setup.spec.ts starts as a device that has seen the setup page, so the
 *  first-run redirect to /setup never meets a board test. */
export const SETUP_SEEN_KEY = "sessionpipe-gui.setup.seen";
/** The suite describes the full interface; Simple mode (the default for a device that has not
 *  chosen) is exercised by settings.spec.ts on purpose. Sessions open as pages, as chosen
 *  (`v` is the stored form's, web/src/lib/settings.ts); a computer that has not chosen opens
 *  them beside, which split.spec.ts and search.spec.ts exercise on purpose. */
export const SETTINGS_KEY = "sessionpipe-gui.settings";
export const SUITE_SETTINGS = { mode: "advanced", openSessions: "page", v: 2 } as const;
export const seenSetup = (origin: string) => ({
  origin,
  localStorage: [
    { name: SETUP_SEEN_KEY, value: "1" },
    { name: SETTINGS_KEY, value: JSON.stringify(SUITE_SETTINGS) },
  ],
});

/** The iPhone Duo's outer display, for the `duo` projects: a finger, 3 px to the pt. (Its
 *  shapes are test/e2e/duo.ts's DUO.) */
const DUO_DEVICE = {
  ...devices["iPhone 13"],
  viewport: { width: 466, height: 678 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 3,
};

const stateDir = path.join(os.tmpdir(), `spgui-e2e-${Date.now()}-${process.pid}`);
process.env.SPGUI_E2E_STATE = stateDir;
const tlsStateDir = `${stateDir}-tls`;
process.env.SPGUI_E2E_TLS_STATE = tlsStateDir;

export default defineConfig({
  testDir: "test/e2e",
  globalTeardown: "./test/e2e/global-teardown.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 1,
  workers: process.env.CI ? 2 : 4,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  outputDir: "test-results",
  use: {
    baseURL: E2E_BASE,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    locale: "en-US",
    timezoneId: "UTC",
    storageState: {
      cookies: [],
      origins: [
        seenSetup(E2E_BASE),
        seenSetup(`http://localhost:${E2E_PORT}`),
        seenSetup(E2E_TLS_BASE),
        seenSetup(`http://127.0.0.1:${E2E_TLS_PORT}`),
      ],
    },
  },
  projects: [
    {
      name: "desktop",
      testIgnore: /(mobile|onboarding|duo(-[a-z]+)?)\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "phone",
      testMatch: /(mobile|onboarding|time-grouping|screenshots|split|select|pool|pool\.shots|attachments)\.spec\.ts/,
      use: {
        ...devices["iPhone 13"],
        browserName: "chromium",
        defaultBrowserType: "chromium",
        viewport: { width: 390, height: 844 },
      },
    },
    {
      // The iPhone Duo (test/e2e/duo.ts has its shapes): a touch screen that starts as the
      // outer display. A spec moves it through the others.
      name: "duo",
      testMatch: /(duo(-[a-z]+)?|time-grouping)\.spec\.ts/,
      use: { ...DUO_DEVICE, browserName: "chromium", defaultBrowserType: "chromium" },
    },
    {
      // The same in WebKit, WKWebView's engine, for what the engine has a say in: what a
      // page keeps when its window changes size (duo-continuity.spec.ts, all of it), and
      // where it stands beside the system's bands (duo.spec.ts's tests tagged @webkit).
      // `npx playwright install webkit` once.
      name: "duo-webkit",
      testMatch: /(duo(-(continuity|composer|drawer))?|time-grouping)\.spec\.ts/,
      // Asked of "project file title tags": a whole file by its name, a test by its tag.
      grep: /duo-continuity\.spec\.ts|@webkit/,
      use: { ...DUO_DEVICE, browserName: "webkit", defaultBrowserType: "webkit" },
    },
  ],
  webServer: [
    {
      // serve.mjs installs the fixture themes with the CLI, then runs dist/cli.js with these args.
      command: `node test/e2e/serve.mjs --port ${E2E_PORT} --state "${stateDir}" --no-outbox --demo --speed 20 --quiet`,
      url: `${E2E_BASE}/api/ui/info`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "ignore",
      stderr: "pipe",
    },
    {
      // TLS mode on its own port and state dir; the readiness check goes over plain http,
      // which the same port also answers. --rp-id localhost because the test browser
      // cannot resolve this machine's .local name. Needs openssl (tls.spec.ts skips if not).
      // --search-home names a folder that holds no history: a test never reads this machine's.
      command: `node dist/cli.js --port ${E2E_TLS_PORT} --state "${tlsStateDir}" --no-outbox --tls --rp-id localhost --test-door --quiet --search-home "${tlsStateDir}-no-history"`,
      url: `http://127.0.0.1:${E2E_TLS_PORT}/api/ui/info`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "ignore",
      stderr: "pipe",
    },
  ],
});
