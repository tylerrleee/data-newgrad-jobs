import { createHash } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";

/**
 * Where the database is kept between Lambda invocations, since /tmp doesn't survive them. A version
 * identifies one saved copy (an S3 ETag, say) so a save can refuse to overwrite a newer one.
 */
export interface SnapshotStore {
  /** Copies the saved database to `path` and returns its version, or undefined if none is saved yet. */
  load(path: string): Promise<string | undefined>;
  /** Saves `path` over the version `load` returned (undefined: none) and returns the new version. */
  save(path: string, version: string | undefined): Promise<string>;
}

/** The saved database changed since it was loaded, so two runs overlapped. */
export class SnapshotConflictError extends Error {}

async function hashOf(file: string): Promise<string | undefined> {
  try {
    return createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A snapshot kept in one local file, versioned by content hash. For tests and local runs. */
export function fileSnapshots(file: string): SnapshotStore {
  return {
    async load(path) {
      const version = await hashOf(file);
      if (version) await copyFile(file, path);
      return version;
    },
    async save(path, version) {
      if ((await hashOf(file)) !== version) throw new SnapshotConflictError(`${file} changed since it was loaded`);
      await copyFile(path, file);
      return (await hashOf(file))!;
    },
  };
}
