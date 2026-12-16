// Runs the Lambda handler on plain Node (node:sqlite), which `bun test` can't: `bun run smoke:node`.
// It is bundled with esbuild first, like the Lambda. A local file stands in for S3 and Slack is fake.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { etDay } from "../src/dates.ts";
import { createHandler } from "../src/lambda.ts";
import { fileSnapshots } from "../src/snapshot.ts";
import { listing } from "./helpers.ts";

assert.equal("Bun" in globalThis, false, "this smoke test is meant for Node");

const dir = mkdtempSync(join(tmpdir(), "jobbo-smoke-"));
const posted: string[] = [];
const listings = [1, 2, 3].map((id) =>
  listing({
    sourceId: `s${id}`,
    url: `https://job-boards.greenhouse.io/acme/jobs/${id}`,
    title: `Data Analyst ${id}`,
    company: id === 3 ? "Beta" : "Acme",
    postedDay: etDay(new Date()),
  }),
);
const quiet = { info() {}, warn: console.warn, error: console.error };
const handler = createHandler({
  store: fileSnapshots(join(dir, "stored.sqlite")),
  dbPath: join(dir, "jobbo.sqlite"),
  sources: [
    {
      name: "simplify",
      source: "simplify",
      minIntervalMinutes: 20,
      fetchListings: async () => ({ changed: true, listings, complete: false, skipped: 0 }),
    },
  ],
  log: quiet,
  slack: async () => ({
    channel: "C1",
    poster: {
      post: async (message) => (posted.push(message.title), `100.${posted.length}`),
      update: async () => {},
      postText: async () => {},
    },
  }),
  paceMs: 0,
});
const context = { getRemainingTimeInMillis: () => 600_000 };

try {
  assert.deepEqual(await handler({}, context), { action: "run", ok: true });
  assert.deepEqual(posted.toSorted(), ["Data Analyst 1", "Data Analyst 2", "Data Analyst 3"]);

  // A second invocation restores the saved database: feeds aren't due, nothing is posted twice.
  assert.deepEqual(await handler({}, context), { action: "run", ok: true });
  assert.equal(posted.length, 3);

  assert.deepEqual(await handler({ action: "requeue", ids: [1] }, context), { action: "requeue", ok: false, jobs: [] });
  console.log("ok: ran on node:sqlite, saved and restored the database");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
