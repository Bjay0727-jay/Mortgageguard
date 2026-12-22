interface Target {
  account: string;
  database: URL;
  storage: URL;
}
interface VerifiedTarget {
  account: string;
  databaseHost: string;
  storageOrigin: string;
}

// These are an independent operator allowlist, captured from the dedicated
// Workers Free and Neon Free dashboards, not derived from deploy credentials.
export function assertStagingTarget(target: Target, expected: VerifiedTarget): void {
  if (!/^[a-f0-9]{32}$/.test(expected.account) || target.account !== expected.account) {
    throw new Error("Cloudflare account is not the verified Workers Free staging account");
  }
  if (!["postgres:", "postgresql:"].includes(target.database.protocol) ||
      target.database.hostname !== expected.databaseHost ||
      !target.database.hostname.endsWith(".neon.tech") ||
      target.database.hostname.includes("-pooler") || target.database.pathname !== "/neondb") {
    throw new Error("Database is not the verified unpooled staging database");
  }
  if (target.storage.protocol !== "https:" || target.storage.origin !== expected.storageOrigin ||
      !target.storage.hostname.endsWith(".neon.tech") ||
      target.storage.pathname !== "/" || target.storage.search || target.storage.hash ||
      target.storage.username || target.storage.password) {
    throw new Error("Object storage is not the verified staging branch endpoint");
  }
}
