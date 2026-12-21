"""
LA RAMP scraper — open bids from the City of Los Angeles open-data portal.

RAMP (https://www.rampla.org) is where the City of Los Angeles posts its bids.
It also carries bids from LA County, LADWP, LAUSD and a few other agencies. The
city publishes every open RAMP bid as a public-domain (CC0) dataset, refreshed
hourly, so this reads one JSON file and never touches the portal itself:

    GET https://data.lacity.org/resource/hf3r-utnq.json

What the dataset does not have: descriptions, contacts or documents. Documents
need a free RAMP account, so `source_url` links to the bid page instead. LA
County rows are cross-posts; don't assume they are the county's full list.

`run_site` (used by mode=all) closes bids that are missing from the latest pull.
For that to be safe, `scrape` raises on any failed, empty or truncated response
instead of returning a partial list.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import AsyncIterator, Optional

import requests

from webscraping.v2.models import RawScrapedEvent, ScraperType, SiteConfig
from webscraping.v2.scrapers.base import BaseScraper

logger = logging.getLogger(__name__)

SITE_ID = "la_ramp"
DATASET_URL = "https://data.lacity.org/resource/hf3r-utnq.json"
ROW_LIMIT = 5000  # Roughly 200 bids are open at a time.
DEFAULT_TIMEOUT = 30

# Dataset departments that are not City of LA departments, or that are better
# known by another name. Anything else becomes "City of Los Angeles - {name}".
_AGENCY_NAMES = {
    "Los Angeles County": "County of Los Angeles",
    "Water & Power": "Los Angeles Department of Water and Power",
    "LAUSD": "Los Angeles Unified School District",
    "Harbor Department, Port of Los Angeles": "Port of Los Angeles",
    "Port of Long Beach": "Port of Long Beach",
    "Housing Authority, City of Los Angeles": "Housing Authority of the City of Los Angeles",
}
_LOCATIONS = {
    "Los Angeles County": "Los Angeles County, CA",
    "Port of Long Beach": "Long Beach, CA",
}

# Already covered by bonfire_lawa, which has the same bids under the same IDs.
_SKIPPED_DEPARTMENTS = {"Airports, Los Angeles World"}

# Cancelled bids stay "Open" in the dataset with "*CANCELLED*" in the title.
_CANCELLED_RE = re.compile(r"^\W*cancell?ed\b", re.IGNORECASE)

# County titles end in " - Closing: 1/14/2027 12:00 PM" or " - Closing:
# Continuous". Titles are cut at 120 characters, so the suffix may be partial.
_CLOSING_SUFFIX_RE = re.compile(r"\s+-\s+Clos(?:i(?:n(?:g(?::.*)?)?)?)?$", re.IGNORECASE)
_CONTINUOUS_RE = re.compile(r"\s+-\s+Closing:\s*Cont", re.IGNORECASE)

# Used when the dataset's type is "None", as it is for most county rows.
_TITLE_TYPES = [
    (re.compile(r"\bRFSQ\b|request for statements? of qualifications?", re.I), "RFSQ"),
    (re.compile(r"\bRFP\b|request for proposals?", re.I), "RFP"),
    (re.compile(r"\bRFQ\b|request for (?:qualifications?|quot)", re.I), "RFQ"),
    (re.compile(r"\bIFB\b|invitation for bids?", re.I), "IFB"),
    (re.compile(r"\bRFB\b|request for bids?", re.I), "RFB"),
    (re.compile(r"\bRFI\b|request for (?:information|interest)", re.I), "RFI"),
    (re.compile(r"\bRFA\b|request for applications?", re.I), "RFA"),
]


def _text(row: dict, key: str) -> str:
    """Return a trimmed field, treating the dataset's literal "None" as blank."""
    value = str(row.get(key) or "").strip()
    return "" if value == "None" else value


def _utc(raw: str) -> str:
    """Mark the dataset's naive timestamps as UTC, which its docs say they are."""
    m = re.fullmatch(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?", raw)
    return f"{m.group(1)}Z" if m else raw


def _procurement_type(raw_type: str, title: str) -> str:
    m = re.match(r"[A-Z]{2,}", raw_type)  # "RFQ-Prequal", "IFB - Invitation for Bid"
    if m:
        return m.group(0)
    for pattern, label in _TITLE_TYPES:
        if pattern.search(title):
            return label
    return ""


class LARampScraper(BaseScraper):
    """Reads all open RAMP bids from the LA open-data portal in one request."""

    def __init__(
        self,
        site_config: SiteConfig,
        batch_offset: int = 0,
        batch_size: Optional[int] = None,
    ):
        super().__init__(site_config)
        self.batch_offset = batch_offset
        self.batch_size = batch_size
        self.total_available: int = 0

    def _fetch_rows(self, max_retries: int = 3) -> list[dict]:
        params = {"$limit": ROW_LIMIT, "$order": "rampid"}
        for attempt in range(max_retries):
            last_try = attempt == max_retries - 1
            try:
                resp = requests.get(DATASET_URL, params=params, timeout=DEFAULT_TIMEOUT)
            except (requests.exceptions.ConnectionError, requests.exceptions.Timeout):
                if last_try:
                    raise
            else:
                if last_try or resp.status_code not in (429, 500, 502, 503, 504):
                    resp.raise_for_status()
                    rows = resp.json()
                    break
            wait = 2 ** (attempt + 1)
            logger.warning(f"[{self.source_id}] Dataset request failed; retrying in {wait}s")
            time.sleep(wait)

        if not isinstance(rows, list) or not rows:
            raise RuntimeError("RAMP dataset returned no rows")
        if len(rows) >= ROW_LIMIT:
            raise RuntimeError(f"RAMP dataset hit the {ROW_LIMIT}-row limit; add paging")
        return rows

    def _build_event(self, row: dict) -> Optional[RawScrapedEvent]:
        """Convert a dataset row, or return None if it should not be listed."""
        ramp_id = _text(row, "rampid")
        raw_title = _text(row, "title")
        url = str((row.get("url") or {}).get("url") or "").strip()
        department = _text(row, "department")
        if not ramp_id or not raw_title or not url:
            logger.warning(f"[{self.source_id}] Skipping incomplete row: {row}")
            return None
        if department in _SKIPPED_DEPARTMENTS or _CANCELLED_RE.match(raw_title):
            return None

        title = _CLOSING_SUFFIX_RE.sub("", raw_title)
        continuous = bool(_CONTINUOUS_RE.search(raw_title))
        category = _text(row, "category")
        if department in _AGENCY_NAMES:
            agency = _AGENCY_NAMES[department]
        else:
            agency = "City of Los Angeles" + (f" - {department}" if department else "")

        description = [f"Solicitation: {title}", f"Issuing Agency: {agency}"]
        if category:
            description.append(f"Category: {category}")
        description.append(f"Location: {_LOCATIONS.get(department, 'Los Angeles, CA')}")
        if continuous:
            description.append("Responses are accepted continuously until the agency closes it.")

        return RawScrapedEvent(
            source_id=self.source_id,
            source_event_id=ramp_id,
            source_url=url,
            title=title,
            description="\n".join(description),
            issuing_agency=agency,
            posted_date=_utc(_text(row, "bidpost")) or None,
            due_date=_utc(_text(row, "closedate")) or None,
            procurement_type=_procurement_type(_text(row, "type"), title),
            raw_metadata={
                "department": department,
                "category": category,
                "ramp_status": _text(row, "stagename"),
                "raw_title": raw_title,
                "continuous": continuous,
                # Nothing here for an LLM to extract requirements from.
                "skip_description_enrichment": True,
            },
        )

    async def scrape(self) -> AsyncIterator[RawScrapedEvent]:
        await self.async_throttle()
        rows = await asyncio.to_thread(self._fetch_rows)
        events = [event for event in map(self._build_event, rows) if event]
        if not events:
            raise RuntimeError(f"None of the {len(rows)} RAMP rows could be used")

        self.total_available = len(events)
        if self.batch_size is not None:
            events = events[self.batch_offset:self.batch_offset + self.batch_size]
        logger.info(
            f"[{self.source_id}] Yielding {len(events)} of {self.total_available} bids "
            f"({len(rows)} dataset rows)"
        )
        for event in events:
            yield event


def get_la_ramp_site_configs() -> dict[str, SiteConfig]:
    return {
        SITE_ID: SiteConfig(
            site_id=SITE_ID,
            name="Los Angeles RAMP",
            url="https://www.rampla.org",
            scraper_type=ScraperType.API,
            min_request_interval_ms=1000,
            priority=1,
        )
    }
