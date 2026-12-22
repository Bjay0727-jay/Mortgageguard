// These values are inlined by Next at build time. Staging never uses a public API URL.
export function apiUrl(path: string): string {
  if (!path.startsWith("/api/v1/")) throw new Error("Expected a Mortgage Guard API path");
  if (process.env.NEXT_PUBLIC_MG_SAME_ORIGIN === "1") return path;
  return (process.env.NEXT_PUBLIC_API_URL || "http://localhost:8787") + path;
}
