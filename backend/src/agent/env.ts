/**
 * Agent-runtime environment bootstrap (side-effect import).
 *
 * Loads backend/.env by absolute path derived from this module's own
 * location, so agent entrypoints work regardless of the invoking
 * working directory (`npm run agent:* --prefix backend` from the repo
 * root only guarantees module resolution, not cwd). Falls back to a
 * plain dotenv load afterwards for any ambient .env. Never prints
 * values; key material stays in process.env for the signer modules.
 */
import dotenv from "dotenv";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const backendEnv = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env");
dotenv.config({ path: backendEnv, quiet: true });
dotenv.config({ quiet: true });
