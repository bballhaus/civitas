"""
SAM.gov Federal Contract Opportunities scraper (Opportunities Public API v2).

Queries GSA's official Opportunities Public API v2:
    GET https://api.sam.gov/opportunities/v2/search

Scoped by default to active federal solicitations with Place of Performance in
California (`state=CA`), covering DoD, VA, GSA, DHS, NASA, USACE, USDA, DOI,
and all other federal agencies with work in California.

Authentication:
    Requires a free public API key from SAM.gov (Account Details -> Public API Key),
    provided via the `SAM_GOV_API_KEY` environment variable or AWS Secrets Manager
    (`civitas/scraping/sam_gov`).
"""

from __future__ import annotations

import asyncio
import hashlib
import html as html_lib
import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncIterator, Optional

import requests

from webscraping.v2.config import (
    S3_BUCKET,
    S3_V2_PREFIX,
    get_s3_client,
    resolve_sam_gov_api_key,
)
from webscraping.v2.models import (
    Award,
    ContactInfo,
    RawScrapedEvent,
    ScraperType,
    SiteConfig,
    Vendor,
)
from webscraping.v2.scrapers.base import BaseScraper

logger = logging.getLogger(__name__)

SAM_API_URL = "https://api.sam.gov/opportunities/v2/search"
SAM_UI_BASE = "https://sam.gov/opp"

# Default procurement types:
#   o = Solicitation, k = Combined Synopsis/Solicitation,
#   p = Presolicitation, r = Sources Sought, s = Special Notice
_DEFAULT_PTYPES = "o,k,p,r,s"
_AWARD_PTYPES = "o,k,p,r,s,a"

_RETRYABLE_STATUSES = {429, 500, 502, 503, 504}
_MAX_PAGE_SIZE = 1000
_DEFAULT_PAGE_SIZE = 100
_DEFAULT_LOOKBACK_DAYS = 364  # Max 1-year window allowed by SAM.gov v2 so long-running open bids aren't dropped
_DEFAULT_MAX_EVENTS = 1000
# A basic SAM.gov key allows 10 requests a day, and every batch used to fetch
# its own listing page. Batches now share each page through S3 for this long.
_PAGE_CACHE_MAX_AGE_SECONDS = 6 * 3600

_PTYPE_MAP = {
    "solicitation": "RFP",
    "combined synopsis/solicitation": "RFP",
    "presolicitation": "Presolicitation",
    "sources sought": "RFI",
    "special notice": "Special Notice",
    "award notice": "Award",
    "justification (j&a)": "Sole Source",
    "intent to bundle requirements (dod-funded)": "Special Notice",
    "o": "RFP",
    "k": "RFP",
    "p": "Presolicitation",
    "r": "RFI",
    "s": "Special Notice",
    "a": "Award",
}

_SET_ASIDE_CODE_LABELS = {
    "SBA": "Total Small Business Set-Aside",
    "SBP": "Partial Small Business Set-Aside",
    "8A": "8(a) Set-Aside",
    "8AN": "8(a) Sole Source",
    "HZC": "HUBZone Set-Aside",
    "HZS": "HUBZone Sole Source",
    "SDVOSBC": "SDVOSB Set-Aside",
    "SDVOSBS": "SDVOSB Sole Source",
    "WOSB": "WOSB Set-Aside",
    "WOSBSS": "WOSB Sole Source",
    "EDWOSB": "EDWOSB Set-Aside",
    "EDWOSBSS": "EDWOSB Sole Source",
    "VSA": "Veteran-Owned Small Business Set-Aside",
    "VSS": "Veteran-Owned Small Business Sole Source",
}


def _redact_api_key(text: str, api_key: str = "") -> str:
    """Strip SAM.gov api_key values from error strings before logging or re-raising."""
    cleaned = re.sub(r"(api_key=)[^&\s'\"]+", r"\1REDACTED", text or "", flags=re.IGNORECASE)
    if api_key:
        cleaned = cleaned.replace(api_key, "REDACTED")
    return cleaned


def _strip_html(raw: str) -> str:
    text = re.sub(r"<[^>]+>", " ", raw or "")
    text = html_lib.unescape(text).replace("\xa0", " ")
    return re.sub(r"\s+", " ", text).strip()


def _format_sam_agency(item: dict[str, Any]) -> str:
    """Turn SAM.gov's dot-delimited fullParentPathName into a readable agency string."""
    parent_path = str(item.get("fullParentPathName") or "").strip()
    if parent_path:
        parts = [p.strip() for p in parent_path.split(".") if p.strip()]
        if len(parts) >= 2:
            # Keep top-level department + most specific office/command
            top = parts[0].title()
            leaf = parts[-1].title() if parts[-1].isupper() else parts[-1]
            if top.lower() != leaf.lower():
                return f"{top} - {leaf}"
            return top
        if parts:
            return parts[0].title() if parts[0].isupper() else parts[0]

    for key in ("department", "subTier", "subtier", "office"):
        val = str(item.get(key) or "").strip()
        if val:
            return val.title() if val.isupper() else val
    return "U.S. Federal Government"


def _sam_work_location(item: dict[str, Any]) -> Optional[str]:
    """Official place of performance ('City, ST' or the state), if stated."""
    pop = item.get("placeOfPerformance") or {}
    if isinstance(pop, dict):
        city_obj = pop.get("city")
        city = (
            city_obj.get("name", "") if isinstance(city_obj, dict) else str(city_obj or "")
        ).strip()
        state_obj = pop.get("state")
        state = (
            state_obj.get("code", "") if isinstance(state_obj, dict) else str(state_obj or "")
        ).strip()
        if city and state:
            return f"{city.title() if city.isupper() else city}, {state.upper()}"
        if state:
            return "California" if state.upper() == "CA" else state.upper()
    return None


def _format_sam_location(item: dict[str, Any], default_state: str = "CA") -> str:
    """Best location hint: place of performance, else the issuing office."""
    work_location = _sam_work_location(item)
    if work_location:
        return work_location

    office = item.get("officeAddress") or {}
    if isinstance(office, dict):
        city = str(office.get("city") or "").strip()
        state = str(office.get("state") or "").strip()
        if city and state:
            return f"{city.title() if city.isupper() else city}, {state.upper()}"

    return "California" if default_state.upper() == "CA" else default_state.upper()


def _extract_sam_contact(item: dict[str, Any]) -> ContactInfo:
    """Pick the primary point of contact (or first listed contact)."""
    pocs = item.get("pointOfContact") or item.get("pointofContact") or []
    if not isinstance(pocs, list) or not pocs:
        return ContactInfo()

    chosen = None
    for poc in pocs:
        if isinstance(poc, dict) and str(poc.get("type") or "").lower() == "primary":
            chosen = poc
            break
    if chosen is None:
        chosen = next((p for p in pocs if isinstance(p, dict)), None)
    if not chosen:
        return ContactInfo()

    return ContactInfo(
        name=(str(chosen.get("fullName") or chosen.get("fullname") or "").strip() or None),
        email=(str(chosen.get("email") or "").strip() or None),
        phone=(str(chosen.get("phone") or "").strip() or None),
    )


def _extract_sam_naics(item: dict[str, Any]) -> list[str]:
    codes: list[str] = []
    raw_single = item.get("naicsCode")
    if raw_single:
        c = re.sub(r"\D", "", str(raw_single))
        if len(c) == 6:
            codes.append(c)
    raw_list = item.get("naicsCodes")
    if isinstance(raw_list, list):
        for entry in raw_list:
            c = re.sub(r"\D", "", str(entry or ""))
            if len(c) == 6 and c not in codes:
                codes.append(c)
    return codes


def _extract_sam_set_asides(item: dict[str, Any]) -> Optional[list[str]]:
    """Official set-aside labels. [] = explicitly unrestricted, None = not stated."""
    desc = str(
        item.get("typeOfSetAsideDescription")
        or item.get("setAside")
        or ""
    ).strip()
    code = str(
        item.get("typeOfSetAside")
        or item.get("setAsideCode")
        or ""
    ).strip().upper()

    if desc.lower() in ("n/a", "null"):
        desc = ""
    if desc.lower() == "none" or re.search(r"no set[\s-]?aside", desc, re.IGNORECASE):
        return []
    if desc:
        return [desc]
    if code == "NONE":
        return []
    if code and code != "N/A":
        return [_SET_ASIDE_CODE_LABELS.get(code, code)]
    return None


def _extract_sam_procurement_type(item: dict[str, Any]) -> str:
    raw_type = str(item.get("type") or item.get("baseType") or "").strip()
    if raw_type:
        mapped = _PTYPE_MAP.get(raw_type.lower())
        if mapped:
            return mapped
        return raw_type
    return "RFP"


def _extract_sam_award(item: dict[str, Any]) -> Optional[Award]:
    raw_award = item.get("award")
    if not isinstance(raw_award, dict) or not raw_award:
        return None

    awardee = raw_award.get("awardee") or {}
    vendor = None
    if isinstance(awardee, dict) and awardee.get("name"):
        loc = awardee.get("location") or {}
        city_obj = loc.get("city") if isinstance(loc, dict) else None
        state_obj = loc.get("state") if isinstance(loc, dict) else None
        vendor = Vendor(
            name=str(awardee.get("name")).strip(),
            city=(city_obj.get("name") if isinstance(city_obj, dict) else None),
            state=(state_obj.get("code") if isinstance(state_obj, dict) else None),
            zip_code=(str(loc.get("zip") or "").strip() or None) if isinstance(loc, dict) else None,
        )

    amount_cents = None
    amount_display = None
    raw_amount = raw_award.get("amount")
    if raw_amount is not None and str(raw_amount).strip():
        try:
            dollars = float(str(raw_amount).replace(",", "").replace("$", "").strip())
            amount_cents = int(round(dollars * 100))
            amount_display = f"${dollars:,.2f}"
        except ValueError:
            amount_display = str(raw_amount).strip()

    award_date = str(raw_award.get("date") or "").strip() or None
    award_num = str(raw_award.get("number") or "").strip()
    if not any((vendor, amount_cents is not None, award_date, award_num)):
        return None

    return Award(
        vendor=vendor,
        amount_cents=amount_cents,
        amount_display=amount_display,
        awarded_date=award_date,
        raw_text=f"Award #{award_num}" if award_num else None,
    )


class SAMGovScraper(BaseScraper):
    """SAM.gov Federal Opportunities API v2 scraper."""

    def __init__(
        self,
        site_config: SiteConfig,
        batch_offset: int = 0,
        batch_size: Optional[int] = None,
        include_awarded: bool = False,
        api_key: Optional[str] = None,
        use_page_cache: bool = False,
    ):
        super().__init__(site_config)
        cfg = site_config.config or {}
        self._state: str = str(cfg.get("state", "CA")).strip().upper()
        self._lookback_days: int = int(cfg.get("lookback_days", _DEFAULT_LOOKBACK_DAYS))
        self._page_size: int = min(int(cfg.get("page_size", _DEFAULT_PAGE_SIZE)), _MAX_PAGE_SIZE)
        self._max_events: int = int(cfg.get("max_events", _DEFAULT_MAX_EVENTS))
        self._fetch_descriptions: bool = bool(cfg.get("fetch_descriptions", False))
        self._max_description_fetches: int = int(cfg.get("max_description_fetches", 25))
        self._api_key_override: Optional[str] = api_key
        self.batch_offset = batch_offset
        self.batch_size = batch_size
        self.include_awarded = include_awarded
        self.use_page_cache = use_page_cache
        self.total_available: int = 0

    def _get_api_key(self) -> str:
        key = (self._api_key_override or resolve_sam_gov_api_key()).strip()
        if not key:
            raise RuntimeError(
                "SAM_GOV_API_KEY not configured. Set SAM_GOV_API_KEY in the environment "
                "or store it in AWS Secrets Manager under 'civitas/scraping/sam_gov'."
            )
        return key

    def _request_json(
        self,
        url: str,
        params: dict[str, Any],
        timeout: int = 30,
        max_attempts: int = 4,
    ) -> dict[str, Any]:
        api_key = str(params.get("api_key") or "")
        last_err_msg = ""
        for attempt in range(max_attempts):
            try:
                resp = requests.get(
                    url,
                    params=params,
                    headers={"Accept": "application/json", "User-Agent": "CivitasBot/2.0"},
                    timeout=timeout,
                )
                if resp.status_code in _RETRYABLE_STATUSES and attempt < max_attempts - 1:
                    retry_after = resp.headers.get("Retry-After")
                    delay = float(retry_after) if retry_after and retry_after.isdigit() else 1.5 * (2 ** attempt)
                    logger.warning(
                        f"[{self.source_id}] HTTP {resp.status_code}, retrying in {delay:.1f}s "
                        f"(attempt {attempt + 1}/{max_attempts})"
                    )
                    time.sleep(min(delay, 30.0))
                    continue
                resp.raise_for_status()
                return resp.json()
            except Exception as e:
                last_err_msg = _redact_api_key(str(e), api_key)
                if attempt < max_attempts - 1:
                    delay = 1.5 * (2 ** attempt)
                    logger.warning(
                        f"[{self.source_id}] Request failed ({last_err_msg}), retrying in {delay:.1f}s "
                        f"(attempt {attempt + 1}/{max_attempts})"
                    )
                    time.sleep(delay)
                    continue
                raise RuntimeError(f"SAM.gov request failed: {last_err_msg}") from None
        raise RuntimeError(f"SAM.gov request failed: {last_err_msg or url}")

    def _fetch_notice_description(self, desc_url: str, api_key: str) -> str:
        """Fetch full notice description text from SAM.gov's noticedesc endpoint."""
        if not desc_url or not desc_url.startswith("https://api.sam.gov/"):
            return ""
        try:
            data = self._request_json(desc_url, params={"api_key": api_key}, timeout=20, max_attempts=2)
            raw = data.get("description") or ""
            return _strip_html(str(raw))
        except Exception as e:
            logger.debug(f"[{self.source_id}] Description fetch failed for {desc_url}: {e}")
            return ""

    def _build_event(
        self,
        item: dict[str, Any],
        extra_description: str = "",
    ) -> Optional[RawScrapedEvent]:
        notice_id = str(item.get("noticeId") or "").strip()
        title = str(item.get("title") or "").strip()
        if not notice_id or not title:
            return None

        sol_num = str(item.get("solicitationNumber") or "").strip()
        # Use noticeId (unique per SAM.gov notice) so presolicitations,
        # solicitations, and award notices sharing a solicitationNumber stay distinct.
        source_event_id = notice_id
        source_url = str(item.get("uiLink") or "").strip() or f"{SAM_UI_BASE}/{notice_id}/view"

        agency = _format_sam_agency(item)
        location = _format_sam_location(item, default_state=self._state)
        work_location = _sam_work_location(item)
        contact = _extract_sam_contact(item)
        naics_codes = _extract_sam_naics(item)
        set_aside_types = _extract_sam_set_asides(item)
        procurement_type = _extract_sam_procurement_type(item)
        award = _extract_sam_award(item)

        # GSA v2 uses responseDeadLine (docs occasionally spell it reponseDeadLine)
        due_date = str(
            item.get("responseDeadLine") or item.get("reponseDeadLine") or ""
        ).strip()
        posted_date = str(item.get("postedDate") or "").strip()
        psc = str(item.get("classificationCode") or "").strip()

        raw_links = item.get("resourceLinks") or []
        attachment_urls = [
            str(u).strip()
            for u in raw_links
            if isinstance(u, str) and u.strip().startswith(("http://", "https://"))
        ]

        # Inline description if not a noticedesc URL
        raw_desc = str(item.get("description") or "").strip()
        inline_desc = "" if raw_desc.startswith(("http://", "https://")) else _strip_html(raw_desc)
        body_text = extra_description or inline_desc

        desc_parts = [f"Solicitation: {title}"]
        if sol_num:
            desc_parts.append(f"Solicitation Number: {sol_num}")
        desc_parts.append(f"Issuing Agency: {agency}")
        if work_location:
            desc_parts.append(f"Place of Performance: {work_location}")
        elif location:
            desc_parts.append(f"Issuing Office Location: {location}")
        if naics_codes:
            desc_parts.append(f"NAICS: {', '.join(naics_codes)}")
        if psc:
            desc_parts.append(f"PSC/Classification Code: {psc}")
        if set_aside_types:
            desc_parts.append(f"Set-Aside: {', '.join(set_aside_types)}")
        if due_date:
            desc_parts.append(f"Response Deadline: {due_date}")
        if body_text:
            desc_parts.append("")
            desc_parts.append(body_text)
        description = "\n".join(desc_parts)

        return RawScrapedEvent(
            source_id=self.source_id,
            source_event_id=source_event_id,
            source_url=source_url,
            title=title,
            description=description,
            issuing_agency=agency,
            posted_date=posted_date or None,
            due_date=due_date or None,
            contact=contact,
            procurement_type=procurement_type,
            attachment_urls=attachment_urls,
            award=award,
            raw_metadata={
                "notice_id": notice_id,
                "solicitation_number": sol_num,
                "naics_codes": naics_codes,
                "set_aside_types": set_aside_types,
                "classification_code": psc,
                "location_hint": location,
                "work_location": work_location,
                "active": item.get("active"),
                "description_url": raw_desc if raw_desc.startswith("https://") else None,
            },
        )

    def _page_cache_key(self, params: dict[str, Any]) -> str:
        """S3 key for one listing page. The query (minus the key) picks the
        folder, so a different window or ptype never reads another's page."""
        query = {k: v for k, v in params.items() if k not in ("api_key", "offset")}
        digest = hashlib.sha1(
            json.dumps(query, sort_keys=True).encode()
        ).hexdigest()[:16]
        return (
            f"{S3_V2_PREFIX}cache/sam_gov/{self.source_id}/{digest}/"
            f"page_{params['offset']}.json"
        )

    def _read_cached_page(self, key: str) -> Optional[dict[str, Any]]:
        try:
            resp = get_s3_client().get_object(Bucket=S3_BUCKET, Key=key)
            age = (datetime.now(timezone.utc) - resp["LastModified"]).total_seconds()
            if age > _PAGE_CACHE_MAX_AGE_SECONDS:
                return None
            data = json.loads(resp["Body"].read())
            return data if isinstance(data, dict) else None
        except Exception as e:
            # A missing or unreadable copy just means asking SAM.gov.
            logger.debug(f"[{self.source_id}] No cached page {key}: {e}")
            return None

    def _write_cached_page(self, key: str, data: dict[str, Any]) -> None:
        try:
            get_s3_client().put_object(
                Bucket=S3_BUCKET,
                Key=key,
                Body=json.dumps(data).encode(),
                ContentType="application/json",
            )
        except Exception as e:
            logger.warning(f"[{self.source_id}] Could not cache page {key}: {e}")

    async def _request_page(self, params: dict[str, Any]) -> dict[str, Any]:
        await self.async_throttle()
        return await asyncio.to_thread(self._request_json, SAM_API_URL, params)

    async def _ensure_snapshot(self, params: dict[str, Any], page_limit: int) -> None:
        """Make sure S3 holds a recent copy of every listing page.

        All pages are fetched back to back, so the copy is one consistent
        snapshot: a notice that SAM.gov drops between batches can't shift
        another one across a page boundary and out of every batch.
        """
        first_key = self._page_cache_key({**params, "offset": 0})
        if await asyncio.to_thread(self._read_cached_page, first_key) is not None:
            return
        max_pages = max(1, -(-self._max_events // page_limit))
        for page_index in range(max_pages):
            page_params = {**params, "offset": page_index}
            try:
                data = await self._request_page(page_params)
            except Exception as e:
                # Page 0 failing means SAM.gov can't be read at all. A later
                # page failing (often the daily quota) shouldn't cost this
                # batch the pages it already has; batches that need the
                # missing page will ask SAM.gov for it themselves.
                if page_index == 0:
                    raise
                logger.warning(
                    f"[{self.source_id}] Snapshot stopped at page {page_index}: {e}"
                )
                break
            rows = data.get("opportunitiesData") or []
            if not rows:
                break
            await asyncio.to_thread(
                self._write_cached_page, self._page_cache_key(page_params), data
            )
            total = int(data.get("totalRecords") or 0)
            if len(rows) < page_limit or (page_index + 1) * page_limit >= total:
                break
        logger.info(f"[{self.source_id}] Saved listing snapshot ({page_index + 1} pages)")

    async def _fetch_page(self, params: dict[str, Any]) -> dict[str, Any]:
        """One listing page, from the shared S3 snapshot when there is one."""
        if self.use_page_cache:
            cached = await asyncio.to_thread(
                self._read_cached_page, self._page_cache_key(params)
            )
            if cached is not None:
                logger.info(f"[{self.source_id}] Using cached page {params['offset']}")
                return cached
        data = await self._request_page(params)
        if self.use_page_cache and data.get("opportunitiesData"):
            # Filling a gap in the snapshot, so the next batch doesn't spend
            # another request on the same page.
            await asyncio.to_thread(
                self._write_cached_page, self._page_cache_key(params), data
            )
        return data

    async def scrape(self) -> AsyncIterator[RawScrapedEvent]:
        api_key = self._get_api_key()
        now = datetime.now(timezone.utc)
        posted_from = (now - timedelta(days=self._lookback_days)).strftime("%m/%d/%Y")
        posted_to = now.strftime("%m/%d/%Y")

        target_limit = (
            self.batch_size
            if self.batch_size is not None
            else self._max_events
        )
        page_limit = max(1, min(self._page_size, _MAX_PAGE_SIZE))
        page_index = self.batch_offset // page_limit
        skip_in_first_page = self.batch_offset % page_limit
        yielded = 0
        desc_fetches = 0

        base_params: dict[str, Any] = {
            "api_key": api_key,
            "postedFrom": posted_from,
            "postedTo": posted_to,
            "ptype": _AWARD_PTYPES if self.include_awarded else _DEFAULT_PTYPES,
            "limit": page_limit,
        }
        if self._state:
            base_params["state"] = self._state
        if not self.include_awarded:
            base_params["rdlfrom"] = posted_to

        if self.use_page_cache:
            await self._ensure_snapshot(base_params, page_limit)

        while yielded < target_limit:
            params = {**base_params, "offset": page_index}
            data = await self._fetch_page(params)
            self.total_available = int(data.get("totalRecords") or 0)
            raw_rows = data.get("opportunitiesData") or []
            if not raw_rows:
                break

            logger.info(
                f"[{self.source_id}] Fetched {len(raw_rows)} opportunities "
                f"(page={page_index}, limit={page_limit}, total={self.total_available})"
            )

            rows = raw_rows[skip_in_first_page:] if skip_in_first_page else raw_rows
            skip_in_first_page = 0

            for item in rows:
                if yielded >= target_limit:
                    break
                if not isinstance(item, dict):
                    continue
                # Skip archived/inactive notices unless include_awarded is set
                if not self.include_awarded and str(item.get("active") or "Yes").lower() == "no":
                    continue

                extra_desc = ""
                raw_desc = str(item.get("description") or "").strip()
                if (
                    self._fetch_descriptions
                    and desc_fetches < self._max_description_fetches
                    and raw_desc.startswith("https://api.sam.gov/")
                ):
                    await self.async_throttle()
                    extra_desc = await asyncio.to_thread(
                        self._fetch_notice_description, raw_desc, api_key
                    )
                    desc_fetches += 1

                event = self._build_event(item, extra_description=extra_desc)
                if event is not None:
                    yielded += 1
                    yield event

            page_index += 1
            if len(raw_rows) < page_limit or page_index * page_limit >= self.total_available:
                break


def get_sam_gov_site_configs() -> dict[str, SiteConfig]:
    """Generate SiteConfig entries for SAM.gov federal procurement feeds."""
    return {
        "sam_gov_ca": SiteConfig(
            site_id="sam_gov_ca",
            name="SAM.gov (Federal Contracts - California)",
            url="https://sam.gov/content/opportunities",
            scraper_type=ScraperType.API,
            schedule_cron="0 */6 * * *",
            min_request_interval_ms=1000,
            priority=1,
            config={
                "state": "CA",
                "lookback_days": _DEFAULT_LOOKBACK_DAYS,
                "page_size": _DEFAULT_PAGE_SIZE,
                "max_events": _DEFAULT_MAX_EVENTS,
                "fetch_descriptions": False,
            },
        ),
    }
