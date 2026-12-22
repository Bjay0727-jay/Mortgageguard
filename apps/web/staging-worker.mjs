import next from "./.open-next/worker.js";
import { forwardStagingApi } from "./src/lib/staging-api-proxy.ts";

export default {
  async fetch(request, env, ctx) {
    return (await forwardStagingApi(request, env.MG_STAGING_ORIGIN, env.MG_STAGING_API))
      ?? next.fetch(request, env, ctx);
  },
};

export * from "./.open-next/worker.js";
