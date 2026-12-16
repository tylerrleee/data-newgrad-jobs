import { GetObjectCommand, PutObjectCommand, S3ServiceException, type S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { s3Snapshots } from "../src/s3-snapshot.ts";
import { SnapshotConflictError } from "../src/snapshot.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jobbo-s3-"));
  path = join(dir, "jobbo.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function failure(name: string, httpStatusCode: number) {
  return new S3ServiceException({ name, $fault: "client", $metadata: { httpStatusCode }, message: name });
}

/** Answers each command with `respond`, recording what was sent. */
function fakeS3(respond: (command: GetObjectCommand | PutObjectCommand) => unknown) {
  const sent: (GetObjectCommand | PutObjectCommand)[] = [];
  const client = {
    async send(command: GetObjectCommand | PutObjectCommand) {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as S3Client;
  return { client, sent };
}

describe("s3Snapshots", () => {
  test("load writes the object to the path and returns its ETag", async () => {
    const { client, sent } = fakeS3(() => ({ ETag: '"abc"', Body: Readable.from([Buffer.from("db bytes")]) }));
    expect(await s3Snapshots("bucket", "jobbo.sqlite", client).load(path)).toBe('"abc"');
    expect(readFileSync(path, "utf8")).toBe("db bytes");
    expect(sent[0]!.input).toEqual({ Bucket: "bucket", Key: "jobbo.sqlite" });
  });

  test("load reports a missing object as no saved database", async () => {
    const { client } = fakeS3(() => failure("NoSuchKey", 404));
    expect(await s3Snapshots("bucket", "jobbo.sqlite", client).load(path)).toBeUndefined();
  });

  test("load fails on any other error, such as AccessDenied, rather than starting empty", async () => {
    const { client } = fakeS3(() => failure("AccessDenied", 403));
    await expect(s3Snapshots("bucket", "jobbo.sqlite", client).load(path)).rejects.toThrow("AccessDenied");
  });

  test("save over a loaded copy is conditional on its ETag", async () => {
    writeFileSync(path, "new bytes");
    const { client, sent } = fakeS3(() => ({ ETag: '"def"' }));
    expect(await s3Snapshots("bucket", "jobbo.sqlite", client).save(path, '"abc"')).toBe('"def"');
    expect(sent[0]!.input).toMatchObject({ Bucket: "bucket", Key: "jobbo.sqlite", IfMatch: '"abc"' });
    expect(sent[0]!.input).not.toHaveProperty("IfNoneMatch");
    expect(Buffer.from((sent[0]!.input as { Body: Buffer }).Body).toString()).toBe("new bytes");
  });

  test("the first save only succeeds if nothing is saved yet", async () => {
    writeFileSync(path, "first");
    const { client, sent } = fakeS3(() => ({ ETag: '"one"' }));
    await s3Snapshots("bucket", "jobbo.sqlite", client).save(path, undefined);
    expect(sent[0]!.input).toMatchObject({ IfNoneMatch: "*" });
    expect(sent[0]!.input).not.toHaveProperty("IfMatch");
  });

  test("a failed condition (412) or a write in flight (409) is a conflict", async () => {
    writeFileSync(path, "x");
    for (const [name, status] of [["PreconditionFailed", 412], ["ConditionalRequestConflict", 409]] as const) {
      const { client } = fakeS3(() => failure(name, status));
      await expect(s3Snapshots("b", "k", client).save(path, '"abc"')).rejects.toBeInstanceOf(SnapshotConflictError);
    }
  });

  test("other save errors are not conflicts, so they are retried", async () => {
    writeFileSync(path, "x");
    const { client } = fakeS3(() => failure("InternalError", 500));
    const error = await s3Snapshots("b", "k", client).save(path, '"abc"').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(S3ServiceException);
    expect(error).not.toBeInstanceOf(SnapshotConflictError);
  });
});
