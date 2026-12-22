import { describe, expect, it } from "vitest";
import { assertStagingTarget } from "./staging-target";
const expected = {
  account: "1".repeat(32),
  databaseHost: "ep-fictional.local.aws.neon.tech",
  storageOrigin: "https://br-fictional.storage.local.aws.neon.tech",
};
const target = {
  account: expected.account,
  database: new URL(`postgresql://${expected.databaseHost}/neondb`),
  storage: new URL(expected.storageOrigin),
};
describe("verified staging destinations", () => {
  it("accepts only the matching account and direct database and branch origin", () => {
    expect(() => assertStagingTarget(target, expected)).not.toThrow();
  });
  it("rejects a different Workers account and a different blank Neon database", () => {
    expect(() => assertStagingTarget({ ...target, account: "2".repeat(32) }, expected)).toThrow(/Cloudflare/);
    expect(() => assertStagingTarget({
      ...target, database: new URL("postgresql://ep-other.local.aws.neon.tech/neondb"),
    }, expected)).toThrow(/Database/);
  });
  it("rejects another branch or a storage URL with a path", () => {
    for (const origin of ["https://br-other.storage.local.aws.neon.tech", expected.storageOrigin + "/wrong"]) {
      expect(() => assertStagingTarget({ ...target, storage: new URL(origin) }, expected)).toThrow(/storage/);
    }
  });
});
