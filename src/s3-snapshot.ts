import { GetObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { createWriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SnapshotConflictError, type SnapshotStore } from "./snapshot.ts";

/**
 * The database as one S3 object. The ETag is the version: saves are conditional (If-Match, or
 * If-None-Match for the first one), so a run that overlapped another fails instead of overwriting it.
 */
export function s3Snapshots(bucket: string, key: string, client = new S3Client({})): SnapshotStore {
  return {
    async load(path) {
      let object;
      try {
        object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      } catch (error) {
        // Without s3:ListBucket, S3 answers a missing key with AccessDenied instead, which stays an error.
        if (error instanceof S3ServiceException && error.name === "NoSuchKey") return undefined;
        throw error;
      }
      if (!object.ETag || !object.Body) throw new Error(`s3://${bucket}/${key} came back without a body or ETag`);
      await pipeline(object.Body as Readable, createWriteStream(path));
      return object.ETag;
    },
    async save(path, version) {
      try {
        const saved = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: await readFile(path),
            ...(version ? { IfMatch: version } : { IfNoneMatch: "*" }),
          }),
        );
        if (!saved.ETag) throw new Error(`s3://${bucket}/${key} was saved without an ETag`);
        return saved.ETag;
      } catch (error) {
        const status = error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
        // 412: the object changed (or exists when none was expected). 409: another write is in flight.
        if (status === 412 || status === 409) {
          throw new SnapshotConflictError(`s3://${bucket}/${key} changed since it was loaded`);
        }
        throw error;
      }
    },
  };
}
