// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { apiUrl } from "./api-url";
import { forwardStagingApi } from "./staging-api-proxy";

const origin = "https://staging.example.invalid";

describe("private staging API routing", () => {
  it("keeps JSON and binary requests on the same origin without a localhost fallback", () => {
    vi.stubEnv("NEXT_PUBLIC_MG_SAME_ORIGIN", "1");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://legacy.example.invalid");
    try {
      expect(apiUrl("/api/v1/loans")).toBe("/api/v1/loans");
      expect(apiUrl("/api/v1/documents/loan/file/download")).toBe("/api/v1/documents/loan/file/download");
    } finally { vi.unstubAllEnvs(); }
  });

  it("passes the exact API request and streams the uncacheable response", async () => {
    const bytes = new Uint8Array([37, 80, 68, 70]);
    const fetch = vi.fn(async (r: Request) => {
      expect(r.url).toBe(origin + "/api/v1/documents/loan/file/download?test=1");
      expect(r.headers.get("Authorization")).toBe("Bearer fictional-test");
      expect(await r.text()).toBe("fictional body");
      return new Response(bytes, { status: 206, headers: {
        "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="sample.pdf"',
      } });
    });
    const response = await forwardStagingApi(new Request(origin + "/api/v1/documents/loan/file/download?test=1", {
      method: "POST", headers: { Origin: origin, Authorization: "Bearer fictional-test" }, body: "fictional body",
    }), origin, { fetch });
    expect(response?.status).toBe(206);
    expect(response?.headers.get("Content-Type")).toBe("application/pdf");
    expect(response?.headers.get("Content-Disposition")).toBe('attachment; filename="sample.pdf"');
    expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(bytes);
  });

  it("does not use an alternate host, cross-origin requests, or an external callback", async () => {
    const fetch = vi.fn();
    const route = (path: string, base = origin, headers?: HeadersInit) =>
      forwardStagingApi(new Request(base + path, { headers }), origin, { fetch });
    expect(await route("/loans")).toBeUndefined();
    expect(await route("/api/v10/loans")).toBeUndefined();
    expect((await route("/api/v1/loans", "https://alias.example.invalid"))?.status).toBe(403);
    expect((await route("/api/v1/loans", origin, { Origin: "https://other.example.invalid" }))?.status).toBe(403);
    expect((await route("/api/v1/integrations/webhook/example"))?.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails closed without its binding and does not expose upstream redirects", async () => {
    const req = new Request(origin + "/api/v1/loans");
    expect((await forwardStagingApi(req, origin, undefined))?.status).toBe(503);
    expect((await forwardStagingApi(req, origin, { fetch: async () => Response.redirect("https://legacy.example.invalid") }))?.status).toBe(502);
  });
});
