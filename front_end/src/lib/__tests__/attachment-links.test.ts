import test from "node:test";
import assert from "node:assert/strict";
import { buildAttachmentLinks, isOpenableSourceUrl } from "../attachment-links";

const SIGNED =
  "https://bucket.s3.us-west-2.amazonaws.com/1/0a1b2c3d-1111-2222-3333-444455556666_Bid_Plans.pdf" +
  "?X-Amz-Date=20261221T162009Z&X-Amz-Expires=72000&X-Amz-Signature=x";
const before = new Date("2026-12-22T12:00:00Z");
const after = new Date("2026-12-22T13:00:00Z");

test("signed links stop being openable once they expire", () => {
  assert.equal(isOpenableSourceUrl(SIGNED, before), true);
  assert.equal(isOpenableSourceUrl(SIGNED, after), false);
});

test("Cal eProcure session links are never openable", () => {
  assert.equal(
    isOpenableSourceUrl("https://caleprocure.ca.gov/psc/psfpd1_5/viewredirect/abc/file.pdf"),
    false,
  );
});

test("expired files fall back to the portal page", () => {
  const rfp = { attachmentUrls: [SIGNED], eventUrl: "https://portal.example/1" };
  const [link] = buildAttachmentLinks(rfp, after);
  assert.equal(link.href, "https://portal.example/1");
  assert.equal(link.label, "Bid Plans.pdf");
  assert.equal(link.viaPortal, true);
});

test("a file that wasn't mirrored is still listed beside mirrored ones", () => {
  const links = buildAttachmentLinks(
    {
      mirroredAttachments: [{ s3Key: "k/notice.pdf", filename: "Notice.pdf" }],
      attachmentUrls: ["https://portal.example/files/Notice.pdf", SIGNED],
      eventUrl: "https://portal.example/1",
    },
    before,
  );
  assert.deepEqual(links.map((l) => l.label), ["Notice.pdf", "Bid Plans.pdf"]);
});

test("files whose URLs have no name are all listed", () => {
  const links = buildAttachmentLinks({
    attachmentUrls: ["https://sam.gov/files/1/download", "https://sam.gov/files/2/download"],
    eventUrl: null,
  });
  assert.deepEqual(links.map((l) => l.label), ["Attachment 1", "Attachment 2"]);
});
