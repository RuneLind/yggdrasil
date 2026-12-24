import { afterEach, beforeEach, expect, test } from "bun:test";
import { childEnv } from "./helpers/child-env.ts";

const SET: Record<string, string> = {
  YGGDRASIL_MODEL_CACHE: "/models",
  YGGDRASIL_OFFLINE_MODELS: "1",
  YGGDRASIL_PORT: "9130",
  YGGDRASIL_REPOS: "[]",
  DATABASE_URL: "postgresql://the-tests-own",
  DB_URL: "postgresql://the-tests-own",
};
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [k, v] of Object.entries(SET)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("a server started by a test gets the model cache and the offline switch, and no other setting of the test run", () => {
  const env = childEnv({ YGGDRASIL_PORT: "1" });
  const seen = Object.entries(env).filter(([k]) => k.startsWith("YGGDRASIL_") || k in SET);
  expect(Object.fromEntries(seen)).toEqual({
    YGGDRASIL_MODEL_CACHE: "/models",
    YGGDRASIL_OFFLINE_MODELS: "1",
    YGGDRASIL_PORT: "1",
  });
  expect(env.PATH).toBe(process.env.PATH!);
});
