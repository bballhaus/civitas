import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { getS3Client, purgeObjectVersions } from "../s3";

// Stub the S3 client's send() so the test never touches the network.
type Sent = { name: string; input: Record<string, unknown> };
let sent: Sent[] = [];
let respond: (call: Sent) => unknown = () => ({});

beforeEach(() => {
  sent = [];
  (getS3Client() as unknown as { send: (cmd: unknown) => Promise<unknown> }).send = async (
    cmd,
  ) => {
    const c = cmd as { constructor: { name: string }; input: Record<string, unknown> };
    const call = { name: c.constructor.name, input: c.input };
    sent.push(call);
    return respond(call);
  };
});

const deletes = () => sent.filter((c) => c.name === "DeleteObjectsCommand");
const deletedObjects = () =>
  deletes().flatMap(
    (c) => (c.input.Delete as { Objects: { Key: string; VersionId?: string }[] }).Objects,
  );

test("deletes every version and delete marker by version id", async () => {
  respond = (call) =>
    call.name === "ListObjectVersionsCommand"
      ? {
          Versions: [
            { Key: "uploads/u1/c1/a.pdf", VersionId: "v1" },
            { Key: "uploads/u1/c1/a.pdf", VersionId: "v2" },
          ],
          DeleteMarkers: [{ Key: "uploads/u1/c1/a.pdf", VersionId: "m1" }],
        }
      : {};
  const removed = await purgeObjectVersions({ prefix: "uploads/u1/" });
  assert.equal(removed, 3);
  assert.deepEqual(deletedObjects().map((o) => o.VersionId).sort(), ["m1", "v1", "v2"]);
});

test("follows pagination until the listing is complete", async () => {
  let page = 0;
  respond = (call) => {
    if (call.name !== "ListObjectVersionsCommand") return {};
    page++;
    return page === 1
      ? {
          Versions: [{ Key: "uploads/u1/a", VersionId: "v1" }],
          IsTruncated: true,
          NextKeyMarker: "uploads/u1/a",
          NextVersionIdMarker: "v1",
        }
      : { Versions: [{ Key: "uploads/u1/b", VersionId: "v2" }] };
  };
  assert.equal(await purgeObjectVersions({ prefix: "uploads/u1/" }), 2);
  const lists = sent.filter((c) => c.name === "ListObjectVersionsCommand");
  assert.equal(lists.length, 2);
  assert.equal(lists[1].input.KeyMarker, "uploads/u1/a");
  assert.equal(lists[1].input.VersionIdMarker, "v1");
});

test("an exact key does not match longer keys that share its prefix", async () => {
  respond = (call) =>
    call.name === "ListObjectVersionsCommand"
      ? {
          Versions: [
            { Key: "users/sam.json", VersionId: "v1" },
            { Key: "users/sam.json.bak", VersionId: "v9" },
          ],
        }
      : {};
  assert.equal(await purgeObjectVersions({ key: "users/sam.json" }), 1);
  assert.deepEqual(deletedObjects(), [{ Key: "users/sam.json", VersionId: "v1" }]);
});

test("nothing to delete sends no delete request", async () => {
  respond = () => ({});
  assert.equal(await purgeObjectVersions({ prefix: "uploads/none/" }), 0);
  assert.equal(deletes().length, 0);
});

test("throws when S3 refuses a delete, so callers know files remain", async () => {
  respond = (call) =>
    call.name === "ListObjectVersionsCommand"
      ? { Versions: [{ Key: "uploads/u1/a", VersionId: "v1" }] }
      : { Errors: [{ Key: "uploads/u1/a", Code: "AccessDenied" }] };
  await assert.rejects(purgeObjectVersions({ prefix: "uploads/u1/" }), /AccessDenied/);
});

test("throws when the listing fails", async () => {
  respond = () => {
    throw new Error("network down");
  };
  await assert.rejects(purgeObjectVersions({ prefix: "uploads/u1/" }), /network down/);
});

test("refuses an empty prefix, which would match the whole bucket", async () => {
  await assert.rejects(purgeObjectVersions({ prefix: "" }), /empty/);
  assert.equal(sent.length, 0);
});
