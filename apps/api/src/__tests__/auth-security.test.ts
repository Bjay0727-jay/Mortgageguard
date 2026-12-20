import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { registerSchema, registerInviteSchema, changePasswordSchema } from "../routes/auth";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("public registration is invite-only", () => {
  it("does not accept a client-supplied role, companyId, or companyName", () => {
    const parsed = registerSchema.parse({
      email: "owner@acme.com",
      password: "password123",
      name: "Owner",
      companyName: "Acme Mortgage",
      role: "company_admin",
      companyId: "11111111-1111-1111-1111-111111111111",
    } as Record<string, unknown>);

    expect(parsed).not.toHaveProperty("role");
    expect(parsed).not.toHaveProperty("companyId");
    expect(parsed).not.toHaveProperty("companyName");
  });
});

describe("invite registration takes role/company/email from the invite only", () => {
  it("schema exposes no role, companyId, or email field", () => {
    const keys = Object.keys(registerInviteSchema.shape);
    expect(keys).toEqual(expect.arrayContaining(["token", "name", "password"]));
    expect(keys).not.toContain("role");
    expect(keys).not.toContain("companyId");
    expect(keys).not.toContain("email");
  });

  it("strips an injected role", () => {
    const parsed = registerInviteSchema.parse({
      token: "abc",
      name: "Invitee",
      password: "password123",
      role: "company_admin",
    } as Record<string, unknown>);
    expect(parsed).not.toHaveProperty("role");
  });

  it("requires a token", () => {
    expect(registerInviteSchema.safeParse({ name: "x", password: "password123" }).success).toBe(false);
  });
});

describe("change-password schema", () => {
  it("requires a new password of at least 8 chars and allows omitting current in the schema", () => {
    expect(changePasswordSchema.safeParse({ newPassword: "short" }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ newPassword: "longenough" }).success).toBe(true);
  });
});

describe("recurring database schema setup", () => {
  const sql = readFileSync(resolve(__dirname, "../../../../scripts/db-setup.sql"), "utf8");
  const executableSql = sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, "");

  it("does not automatically create companies or users", () => {
    const insertsIdentity = /\binsert\s+into\s+(?:"?public"?\s*\.\s*)?"?(?:users|companies)"?(?![\w"])/i;
    expect(insertsIdentity.test(executableSql)).toBe(false);
  });

  it("does not rewrite user or company state on replay", () => {
    const mutatesIdentity = /\b(?:update|delete\s+from|truncate(?:\s+table)?)\s+(?:"?public"?\s*\.\s*)?"?(?:users|companies)"?(?![\w"])/i;
    expect(mutatesIdentity.test(executableSql)).toBe(false);
  });
});
