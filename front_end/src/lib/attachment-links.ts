// Which source document links still open in a browser, and which only worked
// for the scraper. OpenGov hands out signed S3 links that expire within a day;
// Cal eProcure's are tied to the session that listed them.
export function isOpenableSourceUrl(raw: string, now: Date = new Date()): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(url.protocol)) return false;
  if (url.hostname.endsWith("caleprocure.ca.gov") && url.pathname.includes("/viewredirect/")) {
    return false;
  }
  const signedAt = url.searchParams.get("X-Amz-Date");
  if (!signedAt) return true;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(signedAt);
  const lifetime = Number(url.searchParams.get("X-Amz-Expires"));
  if (!m || !lifetime) return false;
  const start = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return now.getTime() < start + lifetime * 1000;
}

// Portals prefix uploads with a UUID and use underscores for spaces; show the
// human part of the name.
export function attachmentLabel(filename: string): string {
  return filename
    .replace(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}[_-]?/i, "")
    .replace(/_/g, " ")
    .trim();
}

export interface AttachmentLink {
  href: string;
  label: string;
  key: string;
  /** True when the file itself can't be linked, so href is the RFP's portal page. */
  viaPortal: boolean;
}

export function buildAttachmentLinks(
  rfp: {
    mirroredAttachments?: { s3Key: string; filename: string; originalUrl?: string | null }[] | null;
    attachmentUrls?: string[] | null;
    eventUrl: string | null;
  },
  now: Date = new Date(),
): AttachmentLink[] {
  const links: AttachmentLink[] = (rfp.mirroredAttachments ?? []).map((m, i) => ({
    href: `/api/attachments/${m.s3Key}`,
    label: attachmentLabel(m.filename) || `Attachment ${i + 1}`,
    key: `mirror-${m.s3Key}`,
    viaPortal: false,
  }));
  // Files we couldn't mirror (too big, mirroring off) still need a way in.
  const mirrored = new Set(links.map((l) => l.label.toLowerCase()));
  (rfp.attachmentUrls ?? []).forEach((url, i) => {
    if (!url || url.startsWith("planetbids://")) return;
    let label = "";
    try {
      const last = new URL(url).pathname.split("/").filter(Boolean).pop();
      if (last) label = attachmentLabel(decodeURIComponent(last));
    } catch {}
    // SAM.gov file URLs all end in "/download".
    if (label.toLowerCase() === "download") label = "";
    label ||= `Attachment ${i + 1}`;
    if (mirrored.has(label.toLowerCase())) return;
    const openable = isOpenableSourceUrl(url, now);
    const href = openable ? url : rfp.eventUrl;
    if (href) links.push({ href, label, key: `src-${i}`, viaPortal: !openable });
  });
  return links;
}
