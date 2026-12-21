"""
OpenGov Procurement scraper — multi-tenant Tier-2 structured scraper.

OpenGov Procurement (formerly ProcureNow) is a SaaS platform many CA
cities have migrated onto. Each agency lives at
`https://procurement.opengov.com/portal/{slug}` with a near-identical
DOM, so a single scraper covers many agencies.

Sites are added by appending an entry to OPENGOV_AGENCIES; the runner
picks them up automatically through `get_opengov_site_configs`.

## Direct JSON API — no Cloudflare

The customer-facing portal at `procurement.opengov.com` is fronted by
Cloudflare bot detection, but OpenGov's JSON API host
`api.procurement.opengov.com` is wide open: no challenge, no auth, no
rate-limit headers in normal use. We hit the API directly with
`requests` and skip ScrapingBee entirely. The investigation that
arrived at this is documented in the README.

Two endpoints are used:

  * `POST /api/v1/government/{slug}/project/public`
        body: `{"status": "open", "page": N, "limit": L}`
        → `{"count": int, "rows": [Project, ...]}`

  * `GET  /api/v1/project/{id}`
        → full Project (149 keys; includes `summary`, `attachments[]`,
        contact fields).

PDF attachments are public URLs on `s3.amazonaws.com` (or similar);
they don't require any cookie or token, so we just `requests.get`
each one and feed the bytes to the existing PyMuPDF + Claude Haiku
enrichment pipeline.

If `api.procurement.opengov.com` ever gets put behind Cloudflare, the
fallback is `config.fetch_via_scrapingbee` against the same URL —
ScrapingBee will render and return the JSON body as text. That fallback
is not currently wired up because the API is direct today.
"""

from __future__ import annotations

import asyncio
import html as html_lib
import logging
import os
import re
import tempfile
import time
from typing import AsyncIterator, Optional

import requests

from webscraping.v2.config import MAX_PDF_BYTES
from webscraping.v2.models import ContactInfo, RawScrapedEvent, SiteConfig
from webscraping.v2.scrapers.base import BaseScraper

logger = logging.getLogger(__name__)


OPENGOV_API_BASE = "https://api.procurement.opengov.com/api/v1"


# Cloudflare in front of api.procurement.opengov.com 403s the default
# `python-requests/X.Y.Z` User-Agent. A browser-like UA is enough — we
# tested empty Origin/Referer and got 200, so only UA matters.
_DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
}


# CA agencies on OpenGov Procurement. Slug = the URL segment after /portal/.
# Additional agencies are also loaded dynamically from S3 (scrapes/v2/registry/opengov.json).
OPENGOV_AGENCIES: dict[str, dict] = {
    "opengov_pasadena": {
        "slug": "pasadena",
        "name": "City of Pasadena",
        "url": "https://procurement.opengov.com/portal/pasadena",
    },
    "opengov_acgov": {
        "slug": "acgov",
        "name": "County of Alameda, CA",
        "url": "https://procurement.opengov.com/portal/acgov",
    },
    "opengov_saccounty": {
        "slug": "saccounty",
        "name": "County of Sacramento",
        "url": "https://procurement.opengov.com/portal/saccounty",
    },
    "opengov_palo_alto_ca": {
        "slug": "palo-alto-ca",
        "name": "City of Palo Alto",
        "url": "https://procurement.opengov.com/portal/palo-alto-ca",
    },
    "opengov_santa_monica_ca": {
        "slug": "santa-monica-ca",
        "name": "City of Santa Monica",
        "url": "https://procurement.opengov.com/portal/santa-monica-ca",
    },
    "opengov_ocsan": {
        "slug": "ocsan",
        "name": "Orange County Sanitation District, CA",
        "url": "https://procurement.opengov.com/portal/ocsan",
    },
    "opengov_fresno": {
        "slug": "fresno",
        "name": "City of Fresno",
        "url": "https://procurement.opengov.com/portal/fresno",
    },
    "opengov_anaheim": {
        "slug": "anaheim",
        "name": "The City of Anaheim",
        "url": "https://procurement.opengov.com/portal/anaheim",
    },
    "opengov_morenovalley": {
        "slug": "morenovalley",
        "name": "City of Moreno Valley",
        "url": "https://procurement.opengov.com/portal/morenovalley",
    },
}


# How many bid detail pages to fetch per Lambda invocation. Each detail
# fetch may pull a dozen+ PDFs, so this is the cost-bottleneck knob.
DEFAULT_BATCH_SIZE = 12

# Full (unbatched) scrapes page through the listing at this size.
LISTING_PAGE_SIZE = 50
MAX_LISTING_PAGES = 40

MAX_PDFS_PER_EVENT = 12  # Defensive cap on attachments.

DEFAULT_TIMEOUT = 30  # Seconds for individual API + PDF requests.

# Status filter for the listing API. "open" gives currently-active bids;
# the API also supports "closed" / "awarded" / etc. for historical data
# that we don't currently consume.
DEFAULT_STATUS = "open"


class OpenGovScraper(BaseScraper):
    """Multi-tenant OpenGov Procurement scraper (direct JSON API)."""

    def __init__(
        self,
        site_config: SiteConfig,
        batch_offset: int = 0,
        batch_size: Optional[int] = None,
    ):
        super().__init__(site_config)
        cfg = site_config.config or {}
        self._slug: str = cfg.get("slug", "")
        self._agency_name: str = cfg.get("name", site_config.name)
        self._portal_url: str = cfg.get("url", site_config.url)
        self._status: str = cfg.get("status", DEFAULT_STATUS)
        self.batch_offset = batch_offset
        # No batch size means a full scrape: page through the whole listing.
        self._fetch_all = batch_size is None
        self.batch_size = batch_size or DEFAULT_BATCH_SIZE
        self.total_available: int = 0

    # ------------------------------------------------------------------
    # Top-level orchestration
    # ------------------------------------------------------------------

    async def scrape(self) -> AsyncIterator[RawScrapedEvent]:
        try:
            rows = await asyncio.to_thread(self._list_projects)
        except Exception as e:
            logger.error(f"[{self.source_id}] Listing fetch failed: {e}")
            return

        logger.info(
            f"[{self.source_id}] Listing returned {len(rows)} rows "
            f"(total {self.total_available}); fetching detail for each"
        )

        for row in rows:
            project_id = row.get("id")
            if not project_id:
                continue
            try:
                await self.async_throttle()
                detail = await asyncio.to_thread(self._fetch_detail, project_id)
            except Exception as e:
                logger.warning(
                    f"[{self.source_id}] Detail fetch failed for "
                    f"{project_id}: {e}"
                )
                continue

            event = self._build_event(detail, row)
            if event is None:
                continue
            try:
                await asyncio.to_thread(self._download_attachments, event, detail)
            except Exception as e:
                # Attachments are best-effort — yield the event with whatever
                # we got and let downstream enrichment do what it can.
                logger.warning(
                    f"[{self.source_id}] Attachment pass failed for "
                    f"{project_id}: {e}"
                )
            logger.info(
                f"[{self.source_id}] Scraped: "
                f"{(event.title or '')[:60]} "
                f"({len(event.attachment_urls)} PDFs)"
            )
            yield event

    # ------------------------------------------------------------------
    # API client
    # ------------------------------------------------------------------

    def _request_with_retry(
        self,
        method: str,
        url: str,
        *,
        max_retries: int = 3,
        **kwargs,
    ) -> requests.Response:
        """Issue an HTTP request with exponential backoff on transient failures."""
        kwargs.setdefault("headers", _DEFAULT_HEADERS)
        kwargs.setdefault("timeout", DEFAULT_TIMEOUT)
        req_fn = getattr(requests, method.lower())
        last_err: Optional[Exception] = None
        for attempt in range(max_retries):
            try:
                resp = req_fn(url, **kwargs)
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < max_retries - 1:
                    wait = 2 ** (attempt + 1)
                    logger.warning(
                        f"[{self.source_id}] HTTP {resp.status_code} for {url}; "
                        f"retrying in {wait}s ({attempt + 1}/{max_retries})"
                    )
                    time.sleep(wait)
                    continue
                resp.raise_for_status()
                return resp
            except requests.exceptions.RequestException as e:
                last_err = e
                if attempt < max_retries - 1:
                    wait = 2 ** (attempt + 1)
                    logger.warning(
                        f"[{self.source_id}] Request error for {url}: {e}; "
                        f"retrying in {wait}s ({attempt + 1}/{max_retries})"
                    )
                    time.sleep(wait)
                    continue
                raise
        raise RuntimeError(f"Request failed after {max_retries} attempts: {last_err}")

    def _list_projects(self) -> list[dict]:
        """POST the listing endpoint and return the slice we need.

        Pagination contract: the orchestrator chains batches by passing
        `batch_offset += batch_size` on each invocation, so batch_offset
        is always a multiple of batch_size in practice. We map that to
        the API's 1-indexed `page` and use `batch_size` as `limit`. If
        an offline caller passes a non-multiple offset we fall back to
        fetching the prefix and slicing.
        """
        body = {"status": self._status}
        if self._fetch_all:
            return self._open_rows(self._list_all_rows(body))
        if self.batch_size > 0 and self.batch_offset % self.batch_size == 0:
            body["page"] = self.batch_offset // self.batch_size + 1
            body["limit"] = self.batch_size
            slice_locally = False
        else:
            body["page"] = 1
            body["limit"] = self.batch_offset + self.batch_size
            slice_locally = True

        url = f"{OPENGOV_API_BASE}/government/{self._slug}/project/public"
        resp = self._request_with_retry("POST", url, json=body)
        data = resp.json()

        self.total_available = int(data.get("count", 0))
        rows = data.get("rows") or []
        if slice_locally:
            rows = rows[self.batch_offset:self.batch_offset + self.batch_size]
        # OpenGov listing-level `status=open` is a category filter ("opportunities
        # the agency considers open") and includes projects whose per-project
        # status is `review`, `closed`, etc. The detail endpoint
        # GET /api/v1/project/{id} 404s for anything where the per-project
        # status isn't `open` — so an unfiltered list silently loses a chunk
        # of detail fetches every run. Live probe on 2026-05-14 against
        # Pasadena saw 2/5 returned rows in `review` state; filtering here
        # is cheaper than logging a warning per dropped row downstream.
        return self._open_rows(rows)

    @staticmethod
    def _open_rows(rows: list[dict]) -> list[dict]:
        return [r for r in rows if (r.get("status") or "").lower() == "open"]

    def _list_all_rows(self, body: dict) -> list[dict]:
        """Fetch listing pages until one has no open rows.

        `count` covers every status (Pasadena reports 1,424 with 15 open), but
        the API returns open projects first, so there's no need to walk years
        of closed ones.
        """
        url = f"{OPENGOV_API_BASE}/government/{self._slug}/project/public"
        rows: list[dict] = []
        for page in range(1, MAX_LISTING_PAGES + 1):
            resp = self._request_with_retry(
                "POST", url, json={**body, "page": page, "limit": LISTING_PAGE_SIZE}
            )
            data = resp.json()
            page_rows = data.get("rows") or []
            self.total_available = int(data.get("count", 0))
            rows.extend(page_rows)
            if len(page_rows) < LISTING_PAGE_SIZE or not self._open_rows(page_rows):
                break
        return rows

    def _fetch_detail(self, project_id: int) -> dict:
        url = f"{OPENGOV_API_BASE}/project/{project_id}"
        resp = self._request_with_retry("GET", url)
        return resp.json()

    # ------------------------------------------------------------------
    # Pure builders (unit-testable without network)
    # ------------------------------------------------------------------

    def _build_event(
        self, detail: dict, listing_row: dict
    ) -> Optional[RawScrapedEvent]:
        project_id = detail.get("id") or listing_row.get("id")
        if not project_id:
            return None

        title = (detail.get("title") or listing_row.get("title") or "").strip()
        if not title:
            return None

        financial_id = (
            detail.get("financialId") or listing_row.get("financialId") or ""
        ).strip()
        source_event_id = financial_id or str(project_id)
        source_url = f"{self._portal_url.rstrip('/')}/projects/{project_id}"

        # Description: prefer detail's `summary` (full HTML); fall back to
        # listing's. Strip HTML tags inline — we keep it simple here; the
        # enrichment pipeline does heavier text cleanup downstream.
        summary_html = detail.get("summary") or listing_row.get("summary") or ""
        description = _strip_html(summary_html)

        # `government.organization` is a nested object containing the
        # full agency profile (logo, address, name, etc.), not a plain
        # string. Pull `name` and fall back to the SiteConfig label.
        agency = self._agency_name
        government = detail.get("government") or {}
        org = government.get("organization")
        if isinstance(org, dict) and org.get("name"):
            agency = org["name"]

        return RawScrapedEvent(
            source_id=self.source_id,
            source_event_id=source_event_id,
            source_url=source_url,
            title=title,
            description=description,
            issuing_agency=agency,
            posted_date=detail.get("releaseProjectDate") or "",
            due_date=detail.get("proposalDeadline") or "",
            contact=_extract_contact(detail),
            procurement_type=_extract_procurement_type(financial_id),
            raw_metadata={
                "project_id": project_id,
                "financial_id": financial_id,
                "status": detail.get("status") or listing_row.get("status") or "",
                "department": (detail.get("department") or {}).get("name") or "",
            },
        )

    # ------------------------------------------------------------------
    # PDF attachment download
    # ------------------------------------------------------------------

    def _download_attachments(self, event: RawScrapedEvent, detail: dict) -> None:
        """Fetch attachment PDFs and stash extracted text on the event.

        Mirrors the Cal eProcure path: download bytes, run PyMuPDF on a
        temp file, populate `event.attachment_urls` and
        `event.raw_metadata['attachment_texts']` so downstream enrichment
        sees them in the shape it already expects. Bytes are also pushed
        into our S3 mirror so the dashboard can serve a stable URL even
        after the source CDN rotates its links.
        """
        from webscraping.v2.pipeline.attachments_mirror import mirror_pdf
        from webscraping.v2.pipeline.enrich import (
            _is_safe_url,
            classify_pdf,
            extract_text_from_pdf,
        )
        from webscraping.v2.utils import make_event_id

        attachments = detail.get("attachments") or []
        if not attachments:
            return

        event_id = make_event_id(event.source_id, event.source_event_id)
        attachment_texts: dict[str, str] = {}
        # Eager-stash sink: append to the live raw_metadata list so partial
        # progress isn't lost if a later attachment fetch raises.
        mirror_sink = event.raw_metadata.setdefault("mirrored_attachments", [])
        for idx, att in enumerate(attachments[:MAX_PDFS_PER_EVENT]):
            url = (att.get("url") or "").strip()
            if not url:
                continue
            filename = (
                att.get("filename")
                or att.get("name")
                or att.get("title")
                or "document.pdf"
            )
            if not filename.lower().endswith(".pdf"):
                # OpenGov hosts non-PDF attachments too (Excel, Word, etc.).
                # Skip them — the LLM enrichment pipeline only handles PDFs.
                ext = (att.get("fileExtension") or "").lower()
                if ext != ".pdf":
                    continue
                filename = f"{filename}.pdf"
            if classify_pdf(filename) == "skip":
                continue

            if not _is_safe_url(url):
                logger.warning(f"  Blocked unsafe PDF URL for {filename}: {url}")
                continue

            tmp_path: Optional[str] = None
            try:
                resp = requests.get(
                    url, headers=_DEFAULT_HEADERS, timeout=DEFAULT_TIMEOUT, stream=True
                )
                if not resp.ok:
                    continue
                chunks: list[bytes] = []
                total_bytes = 0
                oversized = False
                for chunk in resp.iter_content(chunk_size=65536):
                    if not chunk:
                        continue
                    total_bytes += len(chunk)
                    if total_bytes > MAX_PDF_BYTES:
                        logger.warning(
                            f"  Skipping local extraction/mirror for oversized PDF "
                            f"{filename} (>{MAX_PDF_BYTES} bytes); retaining source URL"
                        )
                        if url not in event.attachment_urls:
                            event.attachment_urls.append(url)
                        oversized = True
                        break
                    chunks.append(chunk)
                if oversized:
                    continue
                body = b"".join(chunks)
                if not body or len(body) < 100:
                    continue
                with tempfile.NamedTemporaryFile(
                    suffix=".pdf", delete=False
                ) as tmp:
                    tmp.write(body)
                    tmp_path = tmp.name
                text = extract_text_from_pdf(tmp_path)
                if text:
                    attachment_texts[filename] = text
                    if url not in event.attachment_urls:
                        event.attachment_urls.append(url)
                    logger.info(f"  PDF: {filename} ({len(text)} chars)")
                s3_key = mirror_pdf(event_id, filename, body, fallback_index=idx)
                if s3_key:
                    mirror_sink.append({
                        "filename": filename,
                        "s3_key": s3_key,
                        "original_url": url,
                    })
            except Exception as e:
                logger.debug(f"  PDF fetch failed {filename}: {e}")
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass

        if attachment_texts:
            existing = event.raw_metadata.get("attachment_texts") or {}
            existing.update(attachment_texts)
            event.raw_metadata["attachment_texts"] = existing


# ---------------------------------------------------------------------------
# Pure helpers — exposed for unit testing
# ---------------------------------------------------------------------------

# Match the procurement-type token in a financialId like "2026-RFP-0123",
# "RFB-2026-007", or "2026-IFB-CIV-0216". The token is the first letter
# group between hyphens that isn't a 4-digit year.
_PROC_TYPE_RE = re.compile(r"\b(RFP|RFQ|RFI|IFB|RFB|IFQ|RFO)\b", re.IGNORECASE)


def _extract_procurement_type(financial_id: str) -> str:
    if not financial_id:
        return "RFP"
    m = _PROC_TYPE_RE.search(financial_id)
    return m.group(1).upper() if m else "RFP"


def _extract_contact(detail: dict) -> ContactInfo:
    """Map OpenGov's flat contact* fields onto our ContactInfo shape.

    OpenGov exposes both a project-contact set (`contact*`) and a
    procurement-officer set (`procurement*`). We prefer the project
    contact since that's who the bidder is supposed to reach.
    """
    name = (
        (detail.get("contactDisplayName")
         or detail.get("contactFullName")
         or "").strip()
    )
    if not name:
        first = (detail.get("contactFirstName") or "").strip()
        last = (detail.get("contactLastName") or "").strip()
        name = (first + " " + last).strip()

    email = (detail.get("contactEmail") or "").strip()
    phone = (
        (detail.get("contactPhoneComplete")
         or detail.get("contactPhone")
         or "").strip()
    )
    return ContactInfo(
        name=name or None,
        email=email or None,
        phone=phone or None,
    )


_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")


def _strip_html(html: str) -> str:
    if not html:
        return ""
    text = _TAG_RE.sub(" ", html)
    text = html_lib.unescape(text).replace("\xa0", " ")
    return _WHITESPACE_RE.sub(" ", text).strip()


# ---------------------------------------------------------------------------
# Helper: generate SiteConfig entries
# ---------------------------------------------------------------------------

_S3_REGISTRY_KEY = "scrapes/v2/registry/opengov.json"


def _load_registered_from_s3() -> dict[str, dict]:
    """Load any onboarded OpenGov agencies from S3.

    The onboarding pipeline writes vetted portals here so adding new
    agencies doesn't require a code deploy. Schema: same shape as
    OPENGOV_AGENCIES — a dict keyed by site_id of {slug, name, url}.

    Returns {} on any failure (missing object, no S3 access, parse error).
    """
    try:
        import json as _json
        from webscraping.v2.config import S3_BUCKET, get_s3_client
        s3 = get_s3_client()
        resp = s3.get_object(Bucket=S3_BUCKET, Key=_S3_REGISTRY_KEY)
        data = _json.loads(resp["Body"].read())
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def get_opengov_site_configs() -> dict[str, SiteConfig]:
    """Generate SiteConfig entries for all known OpenGov agencies.

    Combines the in-code seed list (`OPENGOV_AGENCIES`) with any portals
    written to S3 by the onboarding pipeline. In-code entries win on
    site_id collision so emergency overrides still work via deploy.
    """
    merged: dict[str, dict] = {}
    merged.update(_load_registered_from_s3())
    merged.update(OPENGOV_AGENCIES)  # code wins

    configs: dict[str, SiteConfig] = {}
    for site_id, agency in merged.items():
        configs[site_id] = SiteConfig(
            site_id=site_id,
            name=agency["name"],
            url=agency["url"],
            scraper_type="structured",
            min_request_interval_ms=2000,
            config={
                "slug": agency.get("slug", ""),
                "name": agency["name"],
                "url": agency["url"],
            },
        )
    return configs


# ---------------------------------------------------------------------------
# Standalone runner
# ---------------------------------------------------------------------------

async def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    configs = get_opengov_site_configs()
    first_id = next(iter(configs))
    config = configs[first_id]

    scraper = OpenGovScraper(config)
    events = await scraper.run()

    print(f"\nScraped {len(events)} events from {config.name}")
    for e in events[:5]:
        print(f"  - {e.title[:60]}")
        print(f"    bid={e.raw_metadata.get('financial_id')!r}  "
              f"PDFs={len(e.attachment_urls)}  "
              f"contact={e.contact.email!r}")


if __name__ == "__main__":
    asyncio.run(main())
