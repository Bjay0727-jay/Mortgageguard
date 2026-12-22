// S3-compatible storage behind the R2 calls this API makes (get, put, delete).
// Staging uses Neon's private buckets; production keeps its R2 bindings.
import { AwsClient } from "aws4fetch";
import type { Env } from "../env";

export function s3Bucket(env: Env, bucket: string): R2Bucket {
  const client = new AwsClient({
    accessKeyId: env.STORAGE_ACCESS_KEY_ID!,
    secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY!,
    region: env.STORAGE_REGION!,
    service: "s3",
    retries: 2,
  });
  // Neon supports path-style addresses only.
  const objectUrl = (key: string) =>
    `${env.STORAGE_ENDPOINT!.replace(/\/+$/, "")}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const send = async (method: string, key: string, init: RequestInit = {}) => {
    const response = await client.fetch(objectUrl(key), { ...init, method });
    if (response.ok || (response.status === 404 && method !== "PUT")) return response;
    await response.body?.cancel();
    throw new Error(`Storage ${method} failed with status ${response.status}`);
  };

  return {
    async get(key: string) {
      const response = await send("GET", key);
      if (response.status !== 404) return { key, body: response.body };
      await response.body?.cancel();
      return null;
    },
    async put(key: string, value: string | Uint8Array, options?: R2PutOptions) {
      const contentType = (options?.httpMetadata as R2HTTPMetadata | undefined)?.contentType ?? "application/octet-stream";
      const response = await send("PUT", key, { body: value, headers: { "content-type": contentType } });
      await response.body?.cancel();
      return { key };
    },
    async delete(key: string) {
      const response = await send("DELETE", key);
      await response.body?.cancel();
    },
  } as unknown as R2Bucket;
}

// Staging has no R2 bindings, so it can never fall back to a production bucket.
export function withStorage(env: Env): Env {
  if (env.ENVIRONMENT !== "staging" || !env.STORAGE_ENDPOINT) return env;
  return {
    ...env,
    DOCUMENTS: s3Bucket(env, "mortgageguard-staging-documents"),
    EXPORTS: s3Bucket(env, "mortgageguard-staging-audit"),
  };
}
