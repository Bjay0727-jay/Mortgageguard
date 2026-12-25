import { spawn } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const web = "http://localhost:3000";
const api = "http://127.0.0.1:8787";
type Fixture = {
  accounts: ReadonlyArray<{ email: string; password: string }>;
  loanId: string;
  document: { id: string; filename: string; bytes: Buffer };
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
    await page.getByRole("tab", { name: /^Documents\b/ }).click();
    const document = page.locator(`[data-document-id="${fixture.document.id}"]`);
    const originalPath = `${api}/api/v1/documents/${fixture.loanId}/${fixture.document.id}/download`;
    const [originalResponse, originalFile] = await Promise.all([
      page.waitForResponse((r) => r.url() === originalPath && r.request().method() === "GET"),
      page.waitForEvent("download"),
      document.getByRole("button", { name: "Download", exact: true }).click(),
    ]);
    assert.equal(originalResponse.status(), 200);
    assert.match(originalResponse.headers()["content-type"] ?? "", /^application\/pdf/i);
    assert.equal(originalFile.suggestedFilename(), fixture.document.filename);
    assert.deepEqual(await readFile((await originalFile.path())!), fixture.document.bytes);
    console.log("PASS: the original PDF downloaded through the browser with the exact loan, document ID and bytes.");

    // A real Worker save followed by an interrupted response, then a failed
    // checklist read: retry the same write once, then retry only the read.
    await page.getByRole("tab", { name: /^Checklist\b/ }).click();
    const uploadPath = api + "/api/v1/documents/upload/" + fixture.loanId;
    const checklistPath = api + "/api/v1/loans/" + fixture.loanId + "/checklist";
    const savedIds: string[] = [];
    let failChecklistRead = false;
    await page.route(checklistPath, async (route) => {
      if (!failChecklistRead || route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 503, headers: { "access-control-allow-origin": web, "content-type": "application/json" },
        body: '{"error":"Synthetic checklist refresh unavailable"}' });
    });
    await page.route(uploadPath, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const result = await route.fetch();
      assert.ok(result.ok());
      const { document } = await result.json();
      savedIds.push(document.id);
      if (savedIds.length === 1) {
        await route.fulfill({ response: result, status: 503, body: '{"error":"Synthetic lost save response"}' });
      } else {
        failChecklistRead = true;
        await route.fulfill({ response: result });
      }
    });
    await page.getByRole("button", { name: "Upload", exact: true }).first().click();
    const uploadDialog = page.getByRole("dialog");
    await uploadDialog.getByLabel("Select file").setInputFiles({
      name: "synthetic-upload-recovery.pdf", mimeType: "application/pdf", buffer: fixture.document.bytes,
    });
    await uploadDialog.getByRole("button", { name: "Upload document", exact: true }).click();
    await uploadDialog.getByText("Synthetic lost save response", { exact: true }).waitFor();
    await uploadDialog.getByRole("button", { name: "Upload document", exact: true }).click();
    await page.getByText("Loan details could not be refreshed. Retry without uploading again.").waitFor();
    assert.equal(savedIds.length, 2);
    assert.equal(savedIds[0], savedIds[1]);
    await uploadDialog.waitFor({ state: "hidden" });
    failChecklistRead = false;
    await page.getByRole("button", { name: "Retry refresh", exact: true }).click();
    await page.getByText("Loan details could not be refreshed. Retry without uploading again.").waitFor({ state: "hidden" });
    assert.equal(savedIds.length, 2);
    await page.unroute(uploadPath); await page.unroute(checklistPath);
    await page.getByRole("tab", { name: /^Documents\b/ }).click();
    const newDocument = page.locator(`[data-document-id="${savedIds[0]}"]`);
    const [newFile] = await Promise.all([page.waitForEvent("download"), newDocument.getByRole("button", { name: "Download", exact: true }).click()]);
    assert.equal(newFile.suggestedFilename(), "synthetic-upload-recovery.pdf");
    assert.deepEqual(await readFile((await newFile.path())!), fixture.document.bytes);
    console.log("PASS: browser lost response replay retained one document ID; confirmed save refresh retried without POST; exact PDF retrieved.");

    await page.getByRole("tab", { name: "Overview", exact: true }).click();
    await page.getByRole("link", { name: "Open loan evidence packet setup" }).click();
    await page.getByRole("heading", { name: "Evidence Packets", exact: true }).waitFor();
    const packetPath = api + "/api/v1/evidence-packets/loan/" + fixture.loanId;
    await page.getByRole("checkbox", { name: "Include document inventory" }).uncheck();
    // A temporary history failure must not break downloads of the fresh receipt.
    const historyTable = page.getByRole("table", { name: "Evidence packet history" });
    await historyTable.getByRole("row").filter({ hasText: "Loan Evidence Packet — SYNTHETIC-002" }).nth(1).waitFor();
    const history = api + "/api/v1/evidence-packets";
    await page.route(history, (route) => route.fulfill({
      status: route.request().method() === "OPTIONS" ? 204 : 503, headers: {
        "access-control-allow-origin": web,
        "access-control-allow-headers": "authorization",
        "access-control-allow-methods": "GET, OPTIONS",
        "content-type": "application/json",
      },
      body: route.request().method() === "OPTIONS" ? undefined : '{"error":"Synthetic packet history is unavailable"}',
    }));
    const packetAttempts: Array<{ id: string; requestId: string }> = [];
    await page.route(packetPath, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const result = await route.fetch();
      assert.equal(result.status(), 201);
      const { record } = await result.json();
      packetAttempts.push({ id: record.id, requestId: route.request().postDataJSON().requestId });
      if (packetAttempts.length === 1) {
        await route.fulfill({ response: result, status: 503, body: '{"error":"Synthetic lost packet response"}' });
      } else {
        await route.fulfill({ response: result });
      }
    });
    await page.getByRole("button", { name: "Generate packet", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Synthetic lost packet response" }).waitFor();
    const generated = page.waitForResponse((r) => r.url() === packetPath && r.request().method() === "POST");
    await page.getByRole("button", { name: "Retry same packet", exact: true }).click();
    const generatedResponse = await generated;
    assert.equal(packetAttempts.length, 2);
    assert.deepEqual(packetAttempts[0], packetAttempts[1]);
    await page.unroute(packetPath);
    console.log("PASS: browser packet response loss replayed the same intent and returned the same packet ID.");
    assert.equal(generatedResponse.status(), 201);
    assert.equal(generatedResponse.request().postDataJSON().includeDocuments, false);
    const { record, packet } = await generatedResponse.json() as { record: { id: string }; packet: { summary: { status: string; blockerCount: number; warningCount: number } } };
    assert.match(record.id, /^[a-f0-9-]{36}$/i);
    // The API fixture already generated other packets with the same visible title.
    assert.equal(packet.summary.status, "critical");
    assert.ok(packet.summary.blockerCount > 0);
    const actions = page.getByRole("region", { name: "Last confirmed packet" });
    await actions.getByText(`Packet ${record.id.slice(0, 8)}`, { exact: true }).waitFor();
    await actions.getByText("critical", { exact: true }).waitFor();
    const blockerText = `${packet.summary.blockerCount} ${packet.summary.blockerCount === 1 ? "blocker" : "blockers"}`;
    await actions.getByText(blockerText, { exact: false }).waitFor();
    await page.getByRole("alert").filter({ hasText: "Synthetic packet history is unavailable" }).waitFor();
    await page.route(packetPath, (route) => route.fulfill({
      status: route.request().method() === "OPTIONS" ? 204 : 503,
      headers: {
        "access-control-allow-origin": web,
        "access-control-allow-headers": "authorization,content-type",
        "access-control-allow-methods": "POST, OPTIONS",
        "content-type": "application/json",
      },
      body: route.request().method() === "OPTIONS" ? undefined : '{"error":"Synthetic next generation failure"}',
    }));
    await page.getByRole("button", { name: "Generate packet", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Could not confirm a new packet. Any last confirmed packet is unchanged." }).waitFor();
    await actions.getByText(`Packet ${record.id.slice(0, 8)}`, { exact: true }).waitFor();
    await actions.getByText(blockerText, { exact: false }).waitFor();
    for (const format of ["json", "html"] as const) {
      const [response, file] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${api}/api/v1/evidence-packets/${record.id}/download?format=${format}`
          && r.request().method() === "GET"),
        page.waitForEvent("download"),
        actions.getByRole("button", { name: "Download " + format.toUpperCase(), exact: true }).click(),
      ]);
      assert.equal(response.status(), 200);
      assert.equal(file.suggestedFilename(), `evidence-packet-${record.id}.${format}`);
      const bytes = await readFile((await file.path())!, "utf8");
      if (format === "json") {
        const payload = JSON.parse(bytes);
        assert.equal(payload.packetId, record.id);
        assert.equal(payload.scope.loanId, fixture.loanId);
        assert.equal(payload.scope.includeDocuments, false);
        assert.deepEqual(payload.sections.find((section: { key: string }) => section.key === "documents")?.items, []);
      } else {
        assert.match(bytes, /^<!DOCTYPE html>/);
        assert.ok(bytes.includes(`Packet ${record.id}`) && bytes.includes(fixture.loanId));
        assert.ok(bytes.includes("Loan Evidence Packet — SYNTHETIC-002"));
        assert.match(bytes, /<h3>Uploaded documents[^<]*<span class="badge">not_applicable<\/span><\/h3>\s*<p class="muted">No items\.<\/p>/);
      }
    }
    console.log("PASS: JSON and HTML came from the exact generated packet and both honored the hidden inventory while packet history was unavailable.");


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
