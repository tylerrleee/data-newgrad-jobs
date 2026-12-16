import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { etDay } from "../src/dates.ts";
import type { FetchResult, JobSource, Listing } from "../src/job.ts";
import { createHandler, SAVE_MARGIN_MS, type LambdaContext } from "../src/lambda.ts";
import type { Log } from "../src/log.ts";
import type { JobMessage, SlackPoster } from "../src/slack.ts";
import { fileSnapshots, SnapshotConflictError, type SnapshotStore } from "../src/snapshot.ts";
import { listing } from "./helpers.ts";

let dir: string;
let dbPath: string;
let stored: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jobbo-lambda-"));
  dbPath = join(dir, "jobbo.sqlite");
  stored = join(dir, "stored.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const lines: string[] = [];
const log: Log = {
  info: (message) => lines.push(message),
  warn: (message) => lines.push(`WARN ${message}`),
  error: (message) => lines.push(`ERROR ${message}`),
};
beforeEach(() => (lines.length = 0));

const plenty: LambdaContext = { getRemainingTimeInMillis: () => 600_000 };

function jobs(count: number): Listing[] {
  return Array.from({ length: count }, (_, index) =>
    listing({
      sourceId: `s${index + 1}`,
      url: `https://job-boards.greenhouse.io/acme/jobs/${index + 1}`,
      title: `Data Analyst ${index + 1}`,
      postedDay: etDay(new Date()),
    }),
  );
}

function feed(listings: Listing[]): JobSource & { fetches: number } {
  const source = {
    name: "simplify",
    source: "simplify" as const,
    minIntervalMinutes: 20,
    fetches: 0,
    async fetchListings(): Promise<FetchResult> {
      source.fetches++;
      return { changed: true, listings, complete: false, skipped: 0 };
    },
  };
  return source;
}

function poster(fail?: () => unknown): SlackPoster & { posted: string[] } {
  const posted: string[] = [];
  return {
    posted,
    async post(message: JobMessage) {
      const error = fail?.();
      if (error) throw error;
      posted.push(message.title);
      return `100.${posted.length}`;
    },
    async update() {},
    async postText() {},
  };
}

function handlerFor(source: JobSource, slack: SlackPoster, store: SnapshotStore = fileSnapshots(stored)) {
  return createHandler({
    store,
    dbPath,
    sources: [source],
    log,
    slack: async () => ({ channel: "C1", poster: slack }),
    retryDelayMs: 0,
    paceMs: 0,
  });
}

/** Counts how often the store is used. */
function spy(store: SnapshotStore) {
  const counts = { loads: 0, saves: 0 };
  const wrapped: SnapshotStore = {
    async load(path) {
      counts.loads++;
      return store.load(path);
    },
    async save(path, version) {
      counts.saves++;
      return store.save(path, version);
    },
  };
  return { counts, store: wrapped };
}

describe("handler", () => {
  test("starts empty without a saved database, posts, and saves the result", async () => {
    const slack = poster();
    const result = await handlerFor(feed(jobs(2)), slack)({}, plenty);
    expect(result).toEqual({ action: "run", ok: true });
    expect(slack.posted.sort()).toEqual(["Data Analyst 1", "Data Analyst 2"]);
    expect(lines).toContain("WARN no saved database; starting with an empty one");
    expect(await fileSnapshots(stored).load(join(dir, "copy.sqlite"))).toBeDefined();
  });

  test("the next invocation continues from the saved database: nothing is posted twice", async () => {
    const source = feed(jobs(2));
    await handlerFor(source, poster())({}, plenty);

    const again = poster();
    await handlerFor(source, again)({}, plenty);
    expect(source.fetches).toBe(1); // still within the feed's 20 minutes, which only the saved database knows
    expect(again.posted).toEqual([]);
    expect(lines.filter((line) => line.startsWith("WARN no saved"))).toHaveLength(1);
  });

  test("ignores what a previous invocation left in /tmp", async () => {
    writeFileSync(dbPath, "this is not a database");
    writeFileSync(`${dbPath}-journal`, "neither is this");
    const result = await handlerFor(feed(jobs(1)), poster())({}, plenty);
    expect(result.ok).toBe(true);
  });

  test("starts nothing once the time budget is spent, but still saves", async () => {
    const source = feed(jobs(2));
    const slack = poster();
    const { counts, store } = spy(fileSnapshots(stored));
    const late: LambdaContext = { getRemainingTimeInMillis: () => SAVE_MARGIN_MS - 1 };
    await handlerFor(source, slack, store)({}, late);
    expect(source.fetches).toBe(0);
    expect(slack.posted).toEqual([]);
    expect(counts.saves).toBe(1);
    expect(lines).toContain("simplify: out of time, left for the next run");
  });

  test("a dry run saves the fetched listings but posts nothing", async () => {
    const slack = poster();
    await handlerFor(feed(jobs(1)), slack)({ action: "dry-run" }, plenty);
    expect(slack.posted).toEqual([]);

    // The fetch is remembered (the feed isn't due again), and the job is still waiting to be posted.
    const real = poster();
    const source = feed(jobs(1));
    await handlerFor(source, real)({}, plenty);
    expect(source.fetches).toBe(0);
    expect(real.posted).toEqual(["Data Analyst 1"]);
  });

  test("saves the database every ten posts as well as at the end", async () => {
    const { counts, store } = spy(fileSnapshots(stored));
    const slack = poster();
    await handlerFor(feed(jobs(11)), slack, store)({}, plenty);
    expect(slack.posted).toHaveLength(11);
    expect(counts.saves).toBe(2);
  });

  test("a feed failing is recorded, not raised: the run reports ok=false and is saved", async () => {
    const { counts, store } = spy(fileSnapshots(stored));
    const failing = {
      ...feed([]),
      async fetchListings(): Promise<FetchResult> {
        throw new Error("boom");
      },
    };
    const result = await handlerFor(failing, poster(), store)({}, plenty);
    expect(result.ok).toBe(false);
    expect(counts.saves).toBe(1);
  });

  test("an error that stops the run is raised, after the database is saved", async () => {
    const { counts, store } = spy(fileSnapshots(stored));
    const handler = createHandler({
      store,
      dbPath,
      sources: [feed(jobs(1))],
      log,
      slack: async () => {
        throw new Error("the Slack token parameter is empty");
      },
    });
    await expect(handler({}, plenty)).rejects.toThrow("the Slack token parameter is empty");
    expect(counts.saves).toBe(1);
  });

  describe("saving", () => {
    test("retries a failed save, then gives up", async () => {
      const { counts, store } = spy({
        async load() {
          return undefined;
        },
        async save() {
          throw new Error("S3 is down");
        },
      });
      await expect(handlerFor(feed(jobs(1)), poster(), store)({}, plenty)).rejects.toThrow("S3 is down");
      expect(counts.saves).toBe(3);
    });

    test("does not retry a conflict, and stops posting at one", async () => {
      const slack = poster();
      const conflicting: SnapshotStore = {
        async load() {
          return "v1";
        },
        async save() {
          throw new SnapshotConflictError("another run saved first");
        },
      };
      // "v1" isn't a database, so loading it leaves nothing at dbPath and a fresh one is created.
      await expect(handlerFor(feed(jobs(11)), slack, conflicting)({}, plenty)).rejects.toThrow("another run");
      expect(slack.posted).toHaveLength(10); // stopped at the first checkpoint
    });

    test("a database that can't be opened is not saved over the good copy", async () => {
      writeFileSync(stored, "corrupt");
      const { counts, store } = spy(fileSnapshots(stored));
      await expect(handlerFor(feed(jobs(1)), poster(), store)({}, plenty)).rejects.toThrow();
      expect(counts.saves).toBe(0);
    });
  });

  describe("recovery events", () => {
    const hangs = () => new Error("socket hang up"); // Slack may have posted it: the job stays claimed

    test("requeue puts a claimed job back to be posted by the next run", async () => {
      const source = feed(jobs(1));
      const first = await handlerFor(source, poster(hangs))({}, plenty);
      expect(first.ok).toBe(false);

      const requeued = await handlerFor(source, poster())({ action: "requeue", ids: [1] }, plenty);
      expect(requeued).toEqual({ action: "requeue", ok: true, jobs: [1] });

      const slack = poster();
      await handlerFor(source, slack)({}, plenty);
      expect(slack.posted).toEqual(["Data Analyst 1"]);
    });

    test("mark-posted records that it did reach Slack, so it is not posted again", async () => {
      const source = feed(jobs(1));
      await handlerFor(source, poster(hangs))({}, plenty);

      const marked = await handlerFor(source, poster())({ action: "mark-posted", id: 1, ts: "100.1" }, plenty);
      expect(marked).toEqual({ action: "mark-posted", ok: true, jobs: [1] });

      const slack = poster();
      await handlerFor(source, slack)({}, plenty);
      expect(slack.posted).toEqual([]);
    });

    test("reports a job that isn't claimed", async () => {
      const source = feed(jobs(1));
      await handlerFor(source, poster())({}, plenty);
      const result = await handlerFor(source, poster())({ action: "requeue", ids: [1] }, plenty);
      expect(result).toEqual({ action: "requeue", ok: false, jobs: [] });
    });

    test("rejects a malformed event before touching the saved database", async () => {
      const { counts, store } = spy(fileSnapshots(stored));
      const handler = handlerFor(feed(jobs(1)), poster(), store);
      await expect(handler({ action: "requeue", ids: [] }, plenty)).rejects.toThrow("requeue needs");
      await expect(handler({ action: "mark-posted" } as never, plenty)).rejects.toThrow("mark-posted needs");
      await expect(handler({ action: "reboot" } as never, plenty)).rejects.toThrow("unknown action");
      expect(counts).toEqual({ loads: 0, saves: 0 });
    });
  });
});

describe("fileSnapshots", () => {
  test("refuses to save over a copy that changed since it was loaded", async () => {
    const store = fileSnapshots(stored);
    writeFileSync(dbPath, "one");
    const version = await store.save(dbPath, undefined);
    writeFileSync(dbPath, "two");
    await store.save(dbPath, version);
    await expect(store.save(dbPath, version)).rejects.toBeInstanceOf(SnapshotConflictError);
    await expect(store.save(dbPath, undefined)).rejects.toBeInstanceOf(SnapshotConflictError);
  });
});
