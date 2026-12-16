import { setTimeout as sleep } from "node:timers/promises";
import { rm } from "node:fs/promises";
import { openDb } from "./db.ts";
import type { JobSource } from "./job.ts";
import type { Log } from "./log.ts";
import { markPosted, requeue } from "./post.ts";
import { printingPoster, runOnce } from "./run.ts";
import type { SlackPoster } from "./slack.ts";
import { SnapshotConflictError, type SnapshotStore } from "./snapshot.ts";

/** What EventBridge Scheduler sends is {}: a normal run. The other actions are for a person to invoke. */
export type LambdaEvent =
  | { action?: "run" | "dry-run" }
  /** A claimed job never reached Slack: post it on the next run. */
  | { action: "requeue"; ids: number[] }
  /** A claimed job did reach Slack; `ts` (from the message's link) makes it a thread parent. */
  | { action: "mark-posted"; id: number; ts?: string };

export interface LambdaContext {
  getRemainingTimeInMillis(): number;
}

export interface LambdaResult {
  action: string;
  /** False when a feed failed or posting stopped; the run itself still finished and was saved. */
  ok: boolean;
  /** The jobs a requeue or mark-posted changed. */
  jobs?: number[];
}

export interface HandlerDeps {
  store: SnapshotStore;
  /** Where the database is while the function runs (/tmp/...). */
  dbPath: string;
  sources: JobSource[];
  log: Log;
  /** The Slack channel and poster for a real run. Not called for a dry run or a requeue. */
  slack(): Promise<{ channel: string; poster: SlackPoster }>;
  /** Pause before the first save retry, doubled for each one after. */
  retryDelayMs?: number;
  /** Passed to runOnce; tests set 0. */
  paceMs?: number;
}

/** Time kept back at the end of an invocation: the last post takes up to 30s, then the save. */
export const SAVE_MARGIN_MS = 90_000;
const SAVE_ATTEMPTS = 3;

function parse(event: LambdaEvent | undefined): LambdaEvent {
  const parsed = event ?? {};
  switch (parsed.action) {
    case undefined:
    case "run":
    case "dry-run":
      return parsed;
    case "requeue":
      if (!Array.isArray(parsed.ids) || parsed.ids.length === 0 || !parsed.ids.every(Number.isInteger)) {
        throw new Error('requeue needs {"action":"requeue","ids":[<job id>, ...]}');
      }
      return parsed;
    case "mark-posted":
      if (!Number.isInteger(parsed.id)) throw new Error('mark-posted needs {"action":"mark-posted","id":<job id>,"ts":"..."}');
      return parsed;
    default:
      throw new Error(`unknown action ${JSON.stringify((parsed as { action: unknown }).action)}`);
  }
}

/**
 * One invocation: restore the database from the store, do the work, save it back. The function must
 * run one at a time (reserved concurrency 1); the store's conditional save is the backstop if it doesn't.
 */
export function createHandler(deps: HandlerDeps) {
  const { store, dbPath, log } = deps;

  async function save(version: string | undefined): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await store.save(dbPath, version);
      } catch (error) {
        if (error instanceof SnapshotConflictError || attempt >= SAVE_ATTEMPTS) throw error;
        log.warn(`could not save the database (attempt ${attempt} of ${SAVE_ATTEMPTS}): ${String(error)}`);
        await sleep((deps.retryDelayMs ?? 2000) * 2 ** (attempt - 1));
      }
    }
  }

  return async function handler(event: LambdaEvent | undefined, context: LambdaContext): Promise<LambdaResult> {
    const request = parse(event);
    const action = request.action ?? "run";
    const deadline = Date.now() + context.getRemainingTimeInMillis() - SAVE_MARGIN_MS;

    // A warm container keeps /tmp from the last invocation, including a journal a killed one left behind.
    for (const suffix of ["", "-journal", "-wal", "-shm"]) await rm(dbPath + suffix, { force: true });
    let version = await store.load(dbPath);
    if (version === undefined) log.warn("no saved database; starting with an empty one");
    const db = openDb(dbPath, "DELETE");

    let result: LambdaResult;
    let failure: unknown;
    try {
      if (request.action === "requeue") {
        const jobs = requeue(db, request.ids, new Date());
        for (const job of jobs) log.info(`requeued ${job.id}: ${job.title} (${job.url})`);
        result = { action, ok: jobs.length === request.ids.length, jobs: jobs.map((job) => job.id) };
      } else if (request.action === "mark-posted") {
        const { channel } = await deps.slack();
        const job = markPosted(db, request.id, channel, request.ts);
        log.info(job ? `marked ${job.id} as posted: ${job.title} (${job.url})` : `job ${request.id} isn't claimed`);
        result = { action, ok: job !== undefined, jobs: job ? [job.id] : [] };
      } else {
        const dryRun = action === "dry-run";
        const { channel, poster } = dryRun
          ? { channel: process.env.SLACK_CHANNEL_ID ?? "dry-run", poster: printingPoster(log) }
          : await deps.slack();
        // The database is saved every few posts, so a crash repeats few of them. A failed save only warns,
        // except a conflict: another run is writing too, and posting more would only make it worse.
        const checkpoint = dryRun
          ? undefined
          : async () => {
              try {
                version = await store.save(dbPath, version);
              } catch (error) {
                if (error instanceof SnapshotConflictError) throw error;
                log.warn(`could not save the database part-way: ${String(error)}`);
              }
            };
        const ok = await runOnce(db, deps.sources, {
          channel,
          poster,
          dryRun,
          log,
          deadline,
          checkpoint,
          paceMs: deps.paceMs,
        });
        result = { action, ok };
      }
    } catch (error) {
      failure = error;
      log.error(`${action} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    }
    db.close();
    // Saved even after a failure: some jobs may already be on Slack. A failed save fails the invocation.
    await save(version);
    if (failure !== undefined) throw failure;
    return result!;
  };
}
