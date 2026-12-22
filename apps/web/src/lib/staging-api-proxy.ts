interface ApiBinding {
  fetch(request: Request): Promise<Response>;
}

export async function forwardStagingApi(
  request: Request,
  configuredOrigin: string | undefined,
  api: ApiBinding | undefined,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/v1" && !url.pathname.startsWith("/api/v1/")) return;
  const failure = (status: number, error: string) => Response.json({ error }, {
    status, headers: { "Cache-Control": "private, no-store" },
  });
  if (!configuredOrigin || !api) return failure(503, "Staging API is not configured");
  if (url.origin !== configuredOrigin) return failure(403, "Invalid staging host");
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return failure(403, "Invalid request origin");

  // No external callbacks in synthetic staging.
  const path = url.pathname.toLowerCase();
  if (path === "/api/v1/integrations/webhook" || path.startsWith("/api/v1/integrations/webhook/")) {
    return failure(404, "Not found");
  }

  const response = await api.fetch(new Request(request, { redirect: "manual" }))
    .catch(() => failure(503, "Staging API is unavailable"));
  if (response.status >= 300 && response.status < 400 && response.headers.has("Location")) {
    return failure(502, "Unexpected staging API redirect");
  }
  const result = new Response(response.body, response);
  result.headers.set("Cache-Control", "private, no-store");
  return result;
}
