import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../env";
import { withStorage } from "./s3-storage";

const staging = {
  ENVIRONMENT: "staging", STORAGE_ENDPOINT: "https://storage.example.test", STORAGE_REGION: "us-east-2",
  STORAGE_ACCESS_KEY_ID: "key", STORAGE_SECRET_ACCESS_KEY: "secret",
} as Env;
const respond = (status: number, body: string | null = null) => {
  const fetch = vi.fn(async (_request: Request) => new Response(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
afterEach(() => vi.unstubAllGlobals());

it("signs path-style requests to the staging buckets", async () => {
  const fetch = respond(200, "ok");
  const env = withStorage(staging);
  await env.DOCUMENTS.put("company/loan/file name.pdf", new Uint8Array([1]), { httpMetadata: { contentType: "application/pdf" } });
  await env.EXPORTS.get("packet.json");
  const [put, get] = fetch.mock.calls.map(([request]) => request);
  expect(put.url).toBe("https://storage.example.test/mortgageguard-staging-documents/company/loan/file%20name.pdf");
  expect(put.headers.get("content-type")).toBe("application/pdf");
  expect(put.headers.get("authorization")).toContain("/us-east-2/s3/aws4_request");
  expect(get.url).toBe("https://storage.example.test/mortgageguard-staging-audit/packet.json");
});

it("reports missing objects as null and rejects failed requests", async () => {
  respond(404);
  expect(await withStorage(staging).DOCUMENTS.get("missing")).toBeNull();
  await expect(withStorage(staging).DOCUMENTS.put("key", "value")).rejects.toThrow("404");
  respond(403);
  await expect(withStorage(staging).DOCUMENTS.get("key")).rejects.toThrow("403");
});

it("leaves other environments on their own bindings", () => {
  const production = { ...staging, ENVIRONMENT: "production" };
  expect(withStorage(production)).toBe(production);
});
