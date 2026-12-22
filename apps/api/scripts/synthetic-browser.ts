import { spawn } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const web = "http://localhost:3000";
const api = "http://127.0.0.1:8787";
type Fixture = {
  accounts: ReadonlyArray<{ email: string; password: string }>;
  loanId: string;
  fetch: (request: Request) => Promise<Response>;
};

export async function runSyntheticBrowser(fixture: Fixture): Promise<void> {
  const listener = createServer(async (req, res) => {
    try {
      if (req.headers.host !== "127.0.0.1:8787" ||
          (req.headers.origin && req.headers.origin !== web) ||
          !req.url?.startsWith("/api/v1/")) {
        res.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value != null) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const result = await fixture.fetch(new Request(api + req.url, { method: req.method, headers, body }));
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(8787, "127.0.0.1", resolve);
  });
  const cwd = fileURLToPath(new URL("../../web/", import.meta.url));
  const app = spawn(process.execPath, [
    "node_modules/next/dist/bin/next", "dev", "--webpack", "-H", "127.0.0.1", "-p", "3000",
  ], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_API_URL: api,
    },
  });
  let ownServerReady = false;
  if (process.env.MG_SYNTHETIC_BROWSER_DEBUG) { app.stdout?.pipe(process.stdout); app.stderr?.pipe(process.stderr); }
  app.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    if (/Ready in /.test(chunk)) ownServerReady = true;
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline && app.exitCode == null && !app.signalCode) {
      try {
        // A status probe alone is not acceptance; browser asserts the signed-in workflow below.
        ready = ownServerReady && (await fetch("http://127.0.0.1:3000/login", { signal: AbortSignal.timeout(5_000) })).ok;
        if (ready) break;
      } catch { /* Next is still starting. */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(ready && app.exitCode == null, "Loopback Next app did not start (port 3000 must be free)");

    browser = await chromium.launch({ executablePath: process.env.MG_SYNTHETIC_CHROMIUM_PATH });
    async function signIn(account: Fixture["accounts"][number]) {
      const context = await browser!.newContext({ serviceWorkers: "block" });
      await context.route("**/*", (route) => {
        const origin = new URL(route.request().url()).origin;
        return origin === api || origin === web ? route.continue() : route.abort("blockedbyclient");
      });
      const page = await context.newPage();
      await page.goto(web + "/login");
      await page.getByRole("img", { name: "Mortgage Guard" }).waitFor();
      await page.getByLabel("Email", { exact: true }).fill(account.email);
      await page.getByLabel("Password", { exact: true }).fill(account.password);
      const auth = page.waitForResponse((r) => r.url() === api + "/api/v1/auth/login" && r.request().method() === "POST");
      await page.getByRole("button", { name: "Sign In", exact: true }).click();
      assert.equal((await auth).status(), 200);
      await page.waitForURL((url) => url.origin === web && url.pathname !== "/login");
      return page;
    }

    const page = await signIn(fixture.accounts[0]);
    await page.goto(web + "/loans");
    await page.getByRole("link", { name: "SYNTHETIC-002", exact: true }).click();
    await page.waitForURL(web + "/loans/" + fixture.loanId);
    const audit = page.getByRole("heading", { name: "Audit review", exact: true });
    await audit.waitFor();
    // Prove the actual browser reflects the authoritative transaction-log backend.
    await page.getByRole("tab", { name: "Transaction Log (2)", exact: true }).click();
    await page.getByText("2 required transaction-log fields are missing. 5 additional displayed fields are blank.", { exact: true }).waitFor();
    await page.goto(web + "/loans/" + fixture.loanId);
    await page.getByRole("link", { name: "Open loan evidence packet setup" }).click();
    await page.getByRole("heading", { name: "Evidence Packets", exact: true }).waitFor();
    const packetPath = api + "/api/v1/evidence-packets/loan/" + fixture.loanId;
    const generated = page.waitForResponse((r) => r.url() === packetPath && r.request().method() === "POST");
    await page.getByRole("button", { name: "Generate packet", exact: true }).click();
    assert.equal((await generated).status(), 201);
    await page.getByText("Loan Evidence Packet — SYNTHETIC-002", { exact: true }).first().waitFor();

    const other = await signIn(fixture.accounts[1]);
    const denied = other.waitForResponse((r) => r.url() === api + "/api/v1/loans/" + fixture.loanId && r.request().method() === "GET");
    await other.goto(web + "/loans/" + fixture.loanId);
    assert.equal((await denied).status(), 404);
    console.log("PASS: local Chromium signed in, followed the exact loan from queue to packet, and kept the other brokerage out.");
  } finally {
    await browser?.close().catch(() => {});
    if (app.exitCode == null) app.kill();
    await new Promise<void>((resolve) => {
      listener.close(() => resolve());
      listener.closeAllConnections();
    });
  }
}
