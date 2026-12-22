/**
 * Private staging deploy: fictional data only. The --check-only mode performs GETs only.
 *
 * Runs only in a dedicated verified Free account with no live apps. It refuses
 * unverified provider destinations before any write. The web address stays off until
 * the sign-in policy is attached, and is switched off again if a signed-out
 * request gets in.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { hashPassword } from "../src/lib/passwords";
import { assertStagingTarget } from "../src/lib/staging-target";

const API = "mortgageguard-api-staging";
const WEB = "mortgageguard-web-staging";
const DATABASE = "mortgageguard-staging-neon";
const QUEUES = ["compliance", "audit"].flatMap((name) => [`mortgageguard-staging-${name}`, `mortgageguard-staging-${name}-dlq`]);
const NAMESPACES = { RULE_CACHE: "mortgageguard-staging-rule-cache", SESSIONS: "mortgageguard-staging-sessions" };
const MARKER = "mortgageguard-staging";
const apiDir = fileURLToPath(new URL("..", import.meta.url));
const webDir = path.join(apiDir, "../web");

function need(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
const step = (message: string) => console.log(`==> ${message}`);
const hide = (value: string) => { if (value && process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${value}`); };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const args = process.argv.slice(2);
const checkOnly = args.length === 1 && args[0] === "--check-only";
if (args.length && !checkOnly) {
  console.error("Unknown argument. Use --check-only for a read-only check.");
  process.exit(1);
}
// The cloud-write path remains restricted to the explicitly approved workflow.
if (!checkOnly && (process.env.GITHUB_ACTIONS !== "true" || process.env.GITHUB_EVENT_NAME !== "workflow_dispatch")) {
  console.error("Use --check-only locally. Deployment requires the private staging workflow.");
  process.exit(1);
}
function urlInput(name: string): URL {
  const value = need(name);
  try { return new URL(value); } catch { throw new Error(`Invalid URL in ${name}`); }
}

const token = need("STAGING_CLOUDFLARE_API_TOKEN");
const account = need("STAGING_CLOUDFLARE_ACCOUNT_ID");
const databaseUrl = urlInput(checkOnly ? "STAGING_PREFLIGHT_DATABASE_ORIGIN" : "STAGING_DATABASE_URL");
if (checkOnly && (databaseUrl.username || databaseUrl.password)) throw new Error("Do not provide credentials in the preflight database origin");
const emails = checkOnly ? [] : need("STAGING_ACCESS_EMAILS").split(",").map((email) => email.trim()).filter(Boolean);
const owners = [
  { company: "Fictional Cedar Brokerage", name: "Cedar Test Owner", email: "cedar-owner@example.invalid", password: checkOnly ? "" : need("STAGING_CEDAR_PASSWORD") },
  { company: "Fictional Elm Brokerage", name: "Elm Test Owner", email: "elm-owner@example.invalid", password: checkOnly ? "" : need("STAGING_ELM_PASSWORD") },
];
const storage = {
  STORAGE_ENDPOINT: need("STAGING_STORAGE_ENDPOINT"),
  STORAGE_REGION: checkOnly ? "" : need("STAGING_STORAGE_REGION"),
  STORAGE_ACCESS_KEY_ID: checkOnly ? "" : need("STAGING_STORAGE_ACCESS_KEY_ID"),
  STORAGE_SECRET_ACCESS_KEY: checkOnly ? "" : need("STAGING_STORAGE_SECRET_ACCESS_KEY"),
};

type Reply<T> = { success?: boolean; result: T; result_info?: { total_count?: number }; errors?: { code: number; message: string }[] };

async function request<T>(method: string, route: string, body?: unknown): Promise<Reply<T>> {
  if (checkOnly && method !== "GET") throw new Error("Read-only preflight does not permit writes");
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => ({})) as Reply<T>;
  if (!response.ok || !payload.success) {
    const reason = payload.errors?.map((error) => `${error.code} ${error.message}`).join("; ") || `status ${response.status}`;
    throw new Error(checkOnly ? `Cloudflare inventory check failed (HTTP ${response.status})`
      : `Cloudflare ${method} ${route.split("?")[0]} failed: ${reason}`);
  }
  return payload;
}

const cf = async <T = any>(method: string, route: string, body?: unknown): Promise<T> => (await request<T>(method, route, body)).result;

async function list<T>(route: string): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const { result, result_info } = await request<T[]>("GET", `${route}?per_page=100&page=${page}`);
    items.push(...result);
    if (!result.length || items.length >= (result_info?.total_count ?? 0)) return items;
  }
}

function checkInputs() {
  if (need("STAGING_NO_CARD_ACCESS_VERIFIED") !== "yes") {
    throw new Error("No-card Access and Workers Free must be verified before deployment");
  }
  assertStagingTarget({ account, database: databaseUrl, storage: urlInput("STAGING_STORAGE_ENDPOINT") }, {
    account: need("STAGING_VERIFIED_FREE_ACCOUNT_ID"),
    databaseHost: need("STAGING_VERIFIED_NEON_HOST"),
    storageOrigin: need("STAGING_VERIFIED_STORAGE_ORIGIN"),
  });
  if (!["postgres:", "postgresql:"].includes(databaseUrl.protocol) || !databaseUrl.hostname.endsWith(".neon.tech")) {
    throw new Error("STAGING_DATABASE_URL must be a Neon Postgres connection string");
  }
  if (databaseUrl.hostname.includes("-pooler")) throw new Error("Use Neon's direct connection string, not the pooled one");
  if (urlInput("STAGING_STORAGE_ENDPOINT").protocol !== "https:") throw new Error("STAGING_STORAGE_ENDPOINT must use https");
  if (checkOnly) return;
  if (!emails.length || emails.some((email) => !/^[^@\s*]+@[^@\s*]+\.[^@\s*]+$/.test(email))) {
    throw new Error("STAGING_ACCESS_EMAILS must be full email addresses separated by commas");
  }
  if (owners.some((owner) => owner.password.length < 16) || owners[0].password === owners[1].password) {
    throw new Error("The two owner passwords must differ and have at least 16 characters");
  }

}

async function prepareDatabase() {
  const sql = postgres(databaseUrl.href, { max: 1, ssl: "verify-full", onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      const [state] = await tx`SELECT obj_description('public'::regnamespace, 'pg_namespace') AS marker,
        (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables`;
      if (state.marker !== MARKER && state.tables > 0) {
        throw new Error("The database has tables this deploy didn't create. Refusing to change it.");
      }
      await tx.unsafe(await readFile(path.join(apiDir, "../../scripts/db-setup.sql"), "utf8"));
      await tx.unsafe(`COMMENT ON SCHEMA public IS '${MARKER}'`);
      for (const owner of owners) {
        const [existing] = await tx`SELECT id FROM users WHERE email = ${owner.email}`;
        if (existing) continue;
        const [company] = await tx`INSERT INTO companies (name) VALUES (${owner.company}) RETURNING id`;
        await tx`INSERT INTO users (company_id, name, email, role, password_hash)
          VALUES (${company.id}, ${owner.name}, ${owner.email}, 'company_admin', ${await hashPassword(owner.password)})`;
      }
    });
  } finally {
    await sql.end();
  }
}

type Hyperdrive = { id: string; name: string; origin?: { host?: string; database?: string }; caching?: { disabled?: boolean } };

// The database must belong to staging alone, never to a live app.
async function refuseSharedDatabase() {
  const host = (value = "") => value.toLowerCase().replace("-pooler", "");
  const shared = (await list<Hyperdrive>("/hyperdrive/configs"))
    .some((item) => item.name !== DATABASE && host(item.origin?.host) === host(databaseUrl.hostname));
  if (shared) throw new Error("Another app in this account uses this database. Staging needs its own.");
}

async function verifiedHyperdrive(): Promise<string> {
  const id = need("STAGING_VERIFIED_HYPERDRIVE_ID");
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid staging Hyperdrive identifier");
  const bound = await cf<Hyperdrive>("GET", `/hyperdrive/configs/${id}`);
  if (bound.id !== id || bound.name !== DATABASE || bound.origin?.host !== databaseUrl.hostname ||
      bound.origin?.database !== decodeURIComponent(databaseUrl.pathname.slice(1)) || bound.caching?.disabled !== true) {
    throw new Error("Hyperdrive does not match the verified staging database with caching disabled");
  }
  return id;
}

async function ensureNamespaces(): Promise<Record<string, string>> {
  const existing = await list<{ id: string; title: string }>("/storage/kv/namespaces");
  const ids: Record<string, string> = {};
  for (const [binding, title] of Object.entries(NAMESPACES)) {
    ids[binding] = (existing.find((item) => item.title === title) ?? await cf("POST", "/storage/kv/namespaces", { title })).id;
  }
  return ids;
}

async function ensureQueues() {
  const existing = new Set((await list<{ queue_name: string }>("/queues")).map((item) => item.queue_name));
  for (const queue_name of QUEUES) if (!existing.has(queue_name)) await cf("POST", "/queues", { queue_name });
}

function run(cwd: string, args: string[], env: Record<string, string> = {}) {
  const { status } = spawnSync("pnpm", ["exec", ...args], {
    cwd, stdio: "inherit",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true", WRANGLER_SEND_METRICS: "false", ...env } as unknown as NodeJS.ProcessEnv,
  });
  if (status !== 0) throw new Error(`${args.slice(0, 2).join(" ")} failed`);
}
const credentials = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account };

async function deployApi(origin: string, hyperdrive: string, namespaces: Record<string, string>) {
  const config = path.join(apiDir, "wrangler.staging.generated.toml");
  const temporary = await mkdtemp(path.join(tmpdir(), "mg-staging-"));
  const secrets = path.join(temporary, "secrets.json");
  try {
    const base = await readFile(path.join(apiDir, "wrangler.toml"), "utf8");
    await writeFile(config, [
      base,
      `[[env.staging.hyperdrive]]\nbinding = "HYPERDRIVE"\nid = "${hyperdrive}"`,
      ...Object.entries(namespaces).map(([binding, id]) => `[[env.staging.kv_namespaces]]\nbinding = "${binding}"\nid = "${id}"`),
    ].join("\n\n") + "\n");
    const workers = await cf<{ id: string }[]>("GET", "/workers/scripts");
    const saved = workers.some((worker) => worker.id === API) ? await cf<{ name: string }[]>("GET", `/workers/scripts/${API}/secrets`) : [];
    const signingKey = saved.some((secret) => secret.name === "JWT_SECRET") ? {} : { JWT_SECRET: randomBytes(48).toString("base64url") };
    await writeFile(secrets, JSON.stringify({ ...storage, ...signingKey }), { mode: 0o600 });
    run(apiDir, ["wrangler", "deploy", "--config", config, "--env", "staging", "--secrets-file", secrets,
      "--var", "APP_NAME:MortgageGuard", "--var", `APP_BASE_URL:${origin}`], credentials);
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await rm(config, { force: true });
  }
}

function deployWeb(origin: string) {
  run(webDir, ["opennextjs-cloudflare", "build", "--config", "wrangler.staging.toml"], { NEXT_PUBLIC_MG_SAME_ORIGIN: "1", NEXT_PUBLIC_API_URL: "" });
  run(webDir, ["wrangler", "deploy", "--config", "wrangler.staging.toml", "--var", `MG_STAGING_ORIGIN:${origin}`], credentials);
}

const setAddress = (worker: string, enabled: boolean) =>
  cf("POST", `/workers/scripts/${worker}/subdomain`, { enabled, previews_enabled: false });

type AccessApp = {
  id: string; name: string; domain?: string; self_hosted_domains?: string[];
  destinations?: { type?: string; uri?: string; worker_id?: string }[];
};

// Access applies hostname rules before Worker rules, so another application's
// rule for this address (wildcards included) would replace the staging policy.
function overridesStaging(app: AccessApp, hostname: string, workerId: string): boolean {
  const addresses = [app.domain, ...(app.self_hosted_domains ?? []), ...(app.destinations ?? []).map((item) => item.uri)];
  return (app.destinations ?? []).some((item) => item.worker_id === workerId) || addresses.some((address) => {
    if (!address) return false;
    const pattern = address.replace(/^https?:\/\//, "").split(/[/:]/)[0];
    return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i").test(hostname);
  });
}

async function requireSignIn(origin: string) {
  const worker = (await cf<{ id: string; tag?: string }[]>("GET", "/workers/scripts")).find((item) => item.id === WEB);
  if (!worker?.tag) throw new Error("Could not find the staging web Worker's ID");
  const providers = await cf<{ type: string }[]>("GET", "/access/identity_providers");
  if (!providers.length) await cf("POST", "/access/identity_providers", { name: "One-time PIN login", type: "onetimepin", config: {} });
  const app = {
    name: WEB, type: "self_hosted", session_duration: "8h",
    destinations: [{ type: "worker", worker_id: worker.tag }],
    policies: [{ name: "Staging testers", decision: "allow", include: emails.map((email) => ({ email: { email } })) }],
  };
  const apps = await list<AccessApp>("/access/apps");
  if (apps.some((item) => item.name !== WEB && overridesStaging(item, new URL(origin).hostname, worker.tag!))) {
    throw new Error("Another Access application covers the staging address and would override its policy");
  }
  const existing = apps.find((item) => item.name === WEB);
  await (existing ? cf("PUT", `/access/apps/${existing.id}`, app) : cf("POST", "/access/apps", app));
}

async function proveApiIsPrivate() {
  const address = await cf<{ enabled: boolean; previews_enabled: boolean }>("GET", `/workers/scripts/${API}/subdomain`);
  const domains = await cf<{ service: string }[]>("GET", "/workers/domains");
  if (address.enabled || address.previews_enabled || domains.some((domain) => domain.service === API)) {
    throw new Error("The staging API has a public address");
  }
}

// Every signed-out request must be sent to Cloudflare's sign-in page.
async function proveSignedOutIsBlocked(origin: string) {
  const checks: [string, string][] = [["GET", "/"], ["GET", "/login"], ["GET", "/api/v1/loans"], ["POST", "/api/v1/auth/login"], ["GET", "/brand/mortgage-guard-royal-blue.png"]];
  for (const [method, route] of checks) {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(origin + route, { method, redirect: "manual" }).catch(() => null);
      const location = response?.headers.get("location");
      if (response && response.status >= 300 && response.status < 400 && location &&
          new URL(location, origin).hostname.endsWith(".cloudflareaccess.com")) break;
      // A new address can take a while to resolve. Any other answer came from the app.
      const starting = !response || response.status === 404 || response.status >= 520;
      if (!starting || attempt === 24) throw new Error(`Signed-out ${method} ${route} was not sent to sign-in (${response?.status ?? "no response"})`);
      await sleep(5000);
    }
    console.log(`    blocked: ${method} ${route}`);
  }
}

async function main() {
  for (const value of [databaseUrl.hostname, databaseUrl.password, databaseUrl.username, urlInput("STAGING_STORAGE_ENDPOINT").hostname, ...emails]) hide(value);
  checkInputs();

  step("Checking the Cloudflare account");
  const subdomain = (await cf<{ subdomain?: string }>("GET", "/workers/subdomain").catch(() => null))?.subdomain;
  if (!subdomain) throw new Error("Open Workers & Pages once in the Cloudflare dashboard to create its workers.dev subdomain");
  const access = await cf<{ auth_domain?: string }>("GET", "/access/organizations").catch(() => null);
  const expectedAccess = need("STAGING_VERIFIED_ACCESS_DOMAIN");
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(expectedAccess) || access?.auth_domain !== expectedAccess) {
    throw new Error("The verified no-card Access organization was not found. No deployment was attempted.");
  }
  hide(subdomain);
  const origin = `https://${WEB}.${subdomain}.workers.dev`;

  await refuseSharedDatabase();
  const hyperdrive = await verifiedHyperdrive();
  if (checkOnly) {
    step("Read-only target check passed. No database, storage, or Worker writes were attempted.");
    return;
  }

  step("Preparing the database and two fictional brokerages");
  await prepareDatabase();
  step("Checking the staging key-value stores and queues");
  const namespaces = await ensureNamespaces();
  await ensureQueues();
  step("Deploying the private API");
  await deployApi(origin, hyperdrive, namespaces);
  await setAddress(API, false);
  await proveApiIsPrivate();
  step("Deploying the web app without an address");
  deployWeb(origin);
  await setAddress(WEB, false);
  step("Attaching the sign-in policy");
  await requireSignIn(origin);
  await sleep(15_000);
  step("Switching on the address and checking signed-out visitors");
  try {
    await setAddress(WEB, true);
    await proveSignedOutIsBlocked(origin);
  } catch (error) {
    await setAddress(WEB, false).catch(() => {
      console.error("URGENT: could not switch the staging address off. Disable workers.dev for the web Worker in the dashboard.");
    });
    throw error;
  }
  step("Private staging is up. Open the web Worker's workers.dev address from the Cloudflare dashboard.");
}

main().catch((error: unknown) => {
  console.error(`Staging deploy stopped: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
});
