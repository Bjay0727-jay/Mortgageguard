import postgres from "postgres";
import type { Env } from "../env";

// Connection for routes that read or write Postgres arrays (TEXT[], ANY(...)).
// postgres.js only learns array types when it fetches them: with
// `fetch_types: false`, arrays are sent as "a,b" (malformed array literal) and
// TEXT[] columns come back as the raw string "{TX,FL}".
export function connectWithArrays(env: Env) {
  return postgres(env.HYPERDRIVE.connectionString, { max: 5 });
}
