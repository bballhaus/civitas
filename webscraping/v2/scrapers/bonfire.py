"""
Bonfire Procurement scraper — multi-tenant Tier-2 direct JSON API scraper.

Bonfire (by Euna Solutions, `https://{subdomain}.bonfirehub.com`) is widely
used by California transit agencies, airports, water districts, counties,
cities, and school/college districts.

## Direct JSON API — no Playwright, no auth

Each agency's public portal exposes an unauthenticated JSON endpoint:

  * `GET https://{subdomain}.bonfirehub.com/PublicPortal/getOpenPublicOpportunitiesSectionData`
        → `{"success": 1, "payload": {"projects": {id: Project, ...}, "departments": {id: {"DepartmentName": ...}}}}`

  * `GET https://{subdomain}.bonfirehub.com/PublicPortal/getPastPublicOpportunitiesSectionData`
        → historical/closed opportunities (fetched when `include_past=True`).

Sites are registered in `BONFIRE_AGENCIES` (code-level seeds) and optionally
extended via S3 at `scrapes/v2/registry/bonfire.json` without a code deploy.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from typing import AsyncIterator, Optional

import requests

from webscraping.v2.config import S3_BUCKET, S3_V2_PREFIX, get_s3_client
from webscraping.v2.models import ContactInfo, RawScrapedEvent, ScraperType, SiteConfig
from webscraping.v2.scrapers.base import BaseScraper

logger = logging.getLogger(__name__)


_DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
}

DEFAULT_TIMEOUT = 25
DEFAULT_BATCH_SIZE = 50

# Verified California agencies on Bonfire Procurement (`*.bonfirehub.com`).
# Subdomain = the host prefix before `.bonfirehub.com`.
BONFIRE_AGENCIES: dict[str, dict] = {
    # --- Airports & Transit ---
    "bonfire_lawa": {
        "subdomain": "lawa",
        "name": "Los Angeles World Airports (LAWA)",
        "location": "Los Angeles, CA",
        "url": "https://lawa.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_mtc": {
        "subdomain": "mtc",
        "name": "Metropolitan Transportation Commission (MTC)",
        "location": "San Francisco, CA",
        "url": "https://mtc.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_actransit": {
        "subdomain": "actransit",
        "name": "Alameda-Contra Costa Transit District (AC Transit)",
        "location": "Oakland, CA",
        "url": "https://actransit.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_mst": {
        "subdomain": "mst",
        "name": "Monterey-Salinas Transit",
        "location": "Monterey, CA",
        "url": "https://mst.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_omnitrans": {
        "subdomain": "omnitrans",
        "name": "Omnitrans",
        "location": "San Bernardino, CA",
        "url": "https://omnitrans.bonfirehub.com/portal/?tab=openOpportunities",
    },
    # --- Water & Utilities ---
    "bonfire_emwd": {
        "subdomain": "emwd",
        "name": "Eastern Municipal Water District",
        "location": "Riverside County, CA",
        "url": "https://emwd.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_acwd": {
        "subdomain": "acwd",
        "name": "Alameda County Water District",
        "location": "Fremont, CA",
        "url": "https://acwd.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_calwater": {
        "subdomain": "calwater",
        "name": "California Water Service",
        "location": "San Jose, CA",
        "url": "https://calwater.bonfirehub.com/portal/?tab=openOpportunities",
    },
    # --- Cities & Counties ---
    "bonfire_alamedacounty": {
        "subdomain": "alamedacounty",
        "name": "County of Alameda",
        "location": "Alameda County, CA",
        "url": "https://alamedacounty.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_oaklandca": {
        "subdomain": "oaklandca",
        "name": "City of Oakland",
        "location": "Oakland, CA",
        "url": "https://oaklandca.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_cityofirvine": {
        "subdomain": "cityofirvine",
        "name": "City of Irvine",
        "location": "Irvine, CA",
        "url": "https://cityofirvine.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_solanocounty": {
        "subdomain": "solanocounty",
        "name": "County of Solano",
        "location": "Solano County, CA",
        "url": "https://solanocounty.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_yolocounty": {
        "subdomain": "yolocounty",
        "name": "County of Yolo",
        "location": "Yolo County, CA",
        "url": "https://yolocounty.bonfirehub.com/portal/?tab=openOpportunities",
    },
    # --- School & College Districts ---
    "bonfire_egusd": {
        "subdomain": "egusd",
        "name": "Elk Grove Unified School District",
        "location": "Elk Grove, CA",
        "url": "https://egusd.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_ousd": {
        "subdomain": "ousd",
        "name": "Oakland Unified School District",
        "location": "Oakland, CA",
        "url": "https://ousd.bonfirehub.com/portal/?tab=openOpportunities",
    },
    "bonfire_laccd": {
        "subdomain": "laccd",
        "name": "Los Angeles Community College District",
        "location": "Los Angeles, CA",
        "url": "https://laccd.bonfirehub.com/portal/?tab=openOpportunities",
    },
}

_PROC_TYPE_RE = re.compile(
    r"\b(RFP|RFQ|RFI|IFB|RFB|ITB|IFQ|RFO|SOQ)\b",
    re.IGNORECASE,
)


def _format_bonfire_utc(raw: str) -> str:
    """Format Bonfire's naive UTC timestamp ('YYYY-MM-DD HH:MM:SS') as ISO-8601 UTC."""
    val = (raw or "").strip()
    if not val:
        return ""
    m = re.fullmatch(r"(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})", val)
    if m:
        return f"{m.group(1)}T{m.group(2)}Z"
    return val


def _extract_procurement_type(reference_id: str, title: str) -> str:
    for text in (reference_id, title):
        if not text:
            continue
        m = _PROC_TYPE_RE.search(text)
        if m:
            return m.group(1).upper()
    return "RFP"


class BonfireScraper(BaseScraper):
    """Multi-tenant Bonfire Procurement scraper (direct JSON API)."""

    def __init__(
        self,
        site_config: SiteConfig,
        batch_offset: int = 0,
        batch_size: Optional[int] = None,
        include_past: bool = False,
    ):
        super().__init__(site_config)
        cfg = site_config.config or {}
        self._subdomain: str = (cfg.get("subdomain") or "").strip()
        self._agency_name: str = cfg.get("name", site_config.name)
        self._location_hint: str = cfg.get("location", "")
        self.batch_offset = batch_offset
        self.batch_size = batch_size
        self.include_past = include_past
        self.total_available: int = 0

    def _request_json(self, url: str, max_retries: int = 3) -> dict:
        last_err: Optional[Exception] = None
        for attempt in range(max_retries):
            try:
                resp = requests.get(url, headers=_DEFAULT_HEADERS, timeout=DEFAULT_TIMEOUT)
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < max_retries - 1:
                    wait = 2 ** (attempt + 1)
                    logger.warning(
                        f"[{self.source_id}] HTTP {resp.status_code} for {url}; "
                        f"retrying in {wait}s ({attempt + 1}/{max_retries})"
                    )
                    time.sleep(wait)
                    continue
                resp.raise_for_status()
                return resp.json()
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
        raise RuntimeError(f"Bonfire request failed after {max_retries} attempts: {last_err}")

    def _fetch_opportunities(self, endpoint: str) -> tuple[list[dict], dict[str, str]]:
        url = f"https://{self._subdomain}.bonfirehub.com/PublicPortal/{endpoint}"
        data = self._request_json(url)
        if not isinstance(data, dict) or data.get("success") != 1:
            return [], {}
        payload = data.get("payload") or {}
        raw_depts = payload.get("departments") or {}
        dept_map: dict[str, str] = {}
        if isinstance(raw_depts, dict):
            for did, info in raw_depts.items():
                if isinstance(info, dict) and info.get("DepartmentName"):
                    dept_map[str(did)] = str(info["DepartmentName"]).strip()

        raw_projects = payload.get("projects") or {}
        if isinstance(raw_projects, dict):
            projects = list(raw_projects.values())
        elif isinstance(raw_projects, list):
            projects = list(raw_projects)
        else:
            projects = []
        return projects, dept_map

    def _build_event(
        self,
        project: dict,
        dept_map: dict[str, str],
        is_past: bool = False,
    ) -> Optional[RawScrapedEvent]:
        project_id = str(project.get("ProjectID") or "").strip()
        title = str(project.get("ProjectName") or "").strip()
        if not project_id or not title:
            return None

        ref_id = str(project.get("ReferenceID") or "").strip()
        source_event_id = ref_id or project_id
        source_url = f"https://{self._subdomain}.bonfirehub.com/opportunities/{project_id}"

        dept_id = str(project.get("DepartmentID") or "").strip()
        department = dept_map.get(dept_id, "")

        due_date = _format_bonfire_utc(str(project.get("DateClose") or ""))
        posted_date = _format_bonfire_utc(str(project.get("DateOpen") or ""))

        # Build a clean structured description from available listing metadata
        desc_parts = [f"Solicitation: {title}"]
        if ref_id:
            desc_parts.append(f"Reference ID: {ref_id}")
        if department:
            desc_parts.append(f"Department: {department}")
        desc_parts.append(f"Issuing Agency: {self._agency_name}")
        if self._location_hint:
            desc_parts.append(f"Location: {self._location_hint}")
        if due_date:
            desc_parts.append(f"Close Date (UTC): {due_date}")
        description = "\n".join(desc_parts)

        return RawScrapedEvent(
            source_id=self.source_id,
            source_event_id=source_event_id,
            source_url=source_url,
            title=title,
            description=description,
            issuing_agency=self._agency_name,
            posted_date=posted_date,
            due_date=due_date,
            contact=ContactInfo(),
            procurement_type=_extract_procurement_type(ref_id, title),
            raw_metadata={
                "project_id": project_id,
                "reference_id": ref_id,
                "department": department,
                "subdomain": self._subdomain,
                "is_past": is_past,
            },
        )

    async def scrape(self) -> AsyncIterator[RawScrapedEvent]:
        if not self._subdomain:
            logger.error(f"[{self.source_id}] Missing Bonfire subdomain in SiteConfig")
            return

        await self.async_throttle()
        try:
            projects, dept_map = await asyncio.to_thread(
                self._fetch_opportunities,
                "getOpenPublicOpportunitiesSectionData",
            )
        except Exception as e:
            logger.error(f"[{self.source_id}] Open opportunities fetch failed: {e}")
            return

        tagged: list[tuple[dict, bool]] = [(p, False) for p in projects]

        if self.include_past:
            await self.async_throttle()
            try:
                past_projects, past_depts = await asyncio.to_thread(
                    self._fetch_opportunities,
                    "getPastPublicOpportunitiesSectionData",
                )
                dept_map.update(past_depts)
                tagged.extend((p, True) for p in past_projects)
            except Exception as e:
                logger.warning(f"[{self.source_id}] Past opportunities fetch failed: {e}")

        self.total_available = len(tagged)
        if self.batch_size is not None:
            tagged = tagged[self.batch_offset:self.batch_offset + self.batch_size]

        logger.info(
            f"[{self.source_id}] Yielding {len(tagged)} projects "
            f"(total available: {self.total_available})"
        )
        for project, is_past in tagged:
            event = self._build_event(project, dept_map, is_past=is_past)
            if event is not None:
                yield event


# ---------------------------------------------------------------------------
# Dynamic S3 registry + SiteConfig factory
# ---------------------------------------------------------------------------

def _load_dynamic_bonfire_agencies() -> dict[str, dict]:
    """Load Bonfire agencies added to S3 without a code deploy."""
    try:
        s3 = get_s3_client()
        resp = s3.get_object(
            Bucket=S3_BUCKET,
            Key=f"{S3_V2_PREFIX}registry/bonfire.json",
        )
        data = json.loads(resp["Body"].read())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def get_bonfire_site_configs() -> dict[str, SiteConfig]:
    """Generate SiteConfig entries for all Bonfire agencies (code + S3)."""
    merged = {**_load_dynamic_bonfire_agencies(), **BONFIRE_AGENCIES}
    configs: dict[str, SiteConfig] = {}
    for site_id, info in merged.items():
        configs[site_id] = SiteConfig(
            site_id=site_id,
            name=info["name"],
            url=info["url"],
            scraper_type=ScraperType.API,
            schedule_cron="0 */6 * * *",
            min_request_interval_ms=1000,
            priority=2,
            config=info,
        )
    return configs
