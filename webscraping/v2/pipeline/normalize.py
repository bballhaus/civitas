"""
Normalize raw scraped events into the enriched format expected by the frontend.

Reuses the industry/location/capability inference logic that currently lives in
the frontend route.ts, ported to Python so normalization happens at scrape time.
"""

from __future__ import annotations

import re
from typing import Optional

from webscraping.v2.models import (
    AttachmentExtraction,
    EnrichedEvent,
    EventStatus,
    KeyDates,
    MirroredAttachment,
    RawScrapedEvent,
)
from webscraping.v2.utils import make_event_id


# ---------------------------------------------------------------------------
# California counties & cities for location extraction
# ---------------------------------------------------------------------------

CA_COUNTIES = [
    "Alameda", "Alpine", "Amador", "Butte", "Calaveras", "Colusa",
    "Contra Costa", "Del Norte", "El Dorado", "Fresno", "Glenn", "Humboldt",
    "Imperial", "Inyo", "Kern", "Kings", "Lake", "Lassen", "Los Angeles",
    "Madera", "Marin", "Mariposa", "Mendocino", "Merced", "Modoc", "Mono",
    "Monterey", "Napa", "Nevada", "Orange", "Placer", "Plumas", "Riverside",
    "Sacramento", "San Benito", "San Bernardino", "San Diego", "San Francisco",
    "San Joaquin", "San Luis Obispo", "San Mateo", "Santa Barbara", "Santa Clara",
    "Santa Cruz", "Shasta", "Sierra", "Siskiyou", "Solano", "Sonoma",
    "Stanislaus", "Sutter", "Tehama", "Trinity", "Tulare", "Tuolumne",
    "Ventura", "Yolo", "Yuba",
]

CA_CITIES = [
    # Bay Area / Silicon Valley
    "San Francisco", "San Jose", "Oakland", "Fremont", "Santa Clara",
    "Sunnyvale", "Mountain View", "Palo Alto", "Hayward", "Berkeley",
    "Concord", "Vallejo", "Santa Rosa", "Fairfield", "Antioch", "Richmond",
    "Daly City", "San Mateo", "Redwood City", "Livermore", "Pleasanton",
    "Dublin", "Walnut Creek", "Milpitas", "Cupertino", "Menlo Park",
    "South San Francisco", "San Bruno", "Burlingame", "Pacifica", "Pinole",
    "San Rafael", "Novato", "Petaluma", "Napa", "American Canyon",
    "Vacaville", "Benicia", "Suisun", "Gilroy", "Morgan Hill", "Los Gatos",
    "Los Altos Hills", "Los Altos", "Campbell", "Scotts Valley",
    # Sacramento & Northern California
    "Sacramento", "Elk Grove", "Roseville", "Folsom", "Rancho Cordova",
    "West Sacramento", "Davis", "Woodland", "Citrus Heights", "Redding",
    "Chico", "Eureka", "Clearlake", "Lakeport", "Isleton", "Yountville",
    # Central Valley & Sierra
    "Fresno", "Bakersfield", "Stockton", "Modesto", "Visalia", "Clovis",
    "Merced", "Turlock", "Tracy", "Manteca", "Lodi", "Hanford",
    "Porterville", "Delano", "Chowchilla", "Coalinga", "Mammoth Lakes",
    # Central Coast
    "Santa Barbara", "Santa Maria", "San Luis Obispo", "Salinas",
    "Monterey", "Santa Cruz", "Watsonville", "Hollister", "Lompoc",
    "Goleta", "Paso Robles",
    # Southern California
    "Los Angeles", "San Diego", "Long Beach", "Anaheim", "Santa Ana",
    "Riverside", "Irvine", "Chula Vista", "San Bernardino", "Fontana",
    "Moreno Valley", "Glendale", "Huntington Beach", "Santa Clarita",
    "Garden Grove", "Oceanside", "Rancho Cucamonga", "Ontario",
    "Lancaster", "Palmdale", "Corona", "Oxnard", "Torrance", "Pasadena",
    "Escondido", "Orange", "Fullerton", "Thousand Oaks", "Simi Valley",
    "Victorville", "Costa Mesa", "Downey", "Inglewood", "Burbank",
    "Pomona", "Norwalk", "Carson", "El Cajon", "Carlsbad", "Temecula",
    "Murrieta", "Ventura", "Santa Monica", "Redondo Beach",
    "Manhattan Beach", "Culver City", "Beverly Hills", "Calabasas",
    "Bell", "San Marino", "South Pasadena", "Maywood", "Santa Fe Springs",
    "Tustin", "Lake Forest", "La Palma", "Newport Beach", "Palm Springs",
    "Palm Desert", "Banning", "Beaumont", "Jurupa Valley", "Rialto",
    "Patton", "La Mesa", "San Marcos", "National City", "Vista",
]

_SKIP_LOCATION_WORDS = {
    "state", "university", "department", "office", "service",
    "services", "business", "agency", "california", "county", "city",
}


def _extract_location_from_agency(agency: str) -> Optional[str]:
    """Infer California city or county directly from the issuing agency name."""
    if not agency:
        return None
    # "County of Orange", "County of Santa Clara", etc.
    m = re.search(r"\bCounty\s+of\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b", agency)
    if m:
        candidate = m.group(1).strip()
        for county in CA_COUNTIES:
            if county.lower() == candidate.lower():
                return f"{county} County, CA"
    # "Orange County", "Contra Costa County", etc.
    for county in sorted(CA_COUNTIES, key=len, reverse=True):
        if re.search(rf"\b{re.escape(county)}\s+County\b", agency, re.IGNORECASE):
            return f"{county} County, CA"
    # "City of Palo Alto", "Town of Los Gatos", etc.
    m = re.search(r"\b(?:City|Town)\s+of\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b", agency)
    if m:
        city = m.group(1).strip()
        if city.lower() not in _SKIP_LOCATION_WORDS and 1 < len(city) < 40:
            return f"{city}, CA"
    # Known CA city embedded in agency name (e.g. "San Francisco Airport")
    for city in sorted(CA_CITIES, key=len, reverse=True):
        if re.search(rf"\b{re.escape(city)}\b", agency, re.IGNORECASE):
            return f"{city}, CA"
    return None


def extract_location(title: str, description: str, agency: str) -> str:
    """Infer location from title, description, and agency name."""
    text = f"{title}\n{description}"

    # Explicit "City: X" or "County: X"
    city_field = re.search(r"\bCity:\s*([A-Za-z\s]+?)(?:\n|$)", description)
    county_field = re.search(r"\bCounty:\s*([A-Za-z\s]+?)(?:\n|$)", description)
    if city_field:
        city = city_field.group(1).strip()
        if 1 < len(city) < 40:
            county = county_field.group(1).strip() if county_field else ""
            return f"{city}, {county} County, CA" if county else f"{city}, CA"
    if county_field:
        county = county_field.group(1).strip()
        if 1 < len(county) < 40:
            return f"{county} County, CA"

    # "City, CA" pattern
    m = re.search(
        r"\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*),\s*(?:CA|California)(?:\s+\d{5})?",
        text,
    )
    if m:
        city = m.group(1).strip()
        if city.lower() not in _SKIP_LOCATION_WORDS and 1 < len(city) < 40:
            return f"{city}, CA"

    # County names in title/description (longest first so "Santa Clara" beats "Clara")
    for county in sorted(CA_COUNTIES, key=len, reverse=True):
        if f"{county} County" in text:
            return f"{county} County, CA"

    # City names in title/description (longest first so "South San Francisco" beats "San Francisco")
    for city in sorted(CA_CITIES, key=len, reverse=True):
        pattern = rf"\b{re.escape(city)}\b"
        if re.search(pattern, text, re.IGNORECASE):
            return f"{city}, CA"

    # Fallback: issuing agency name (e.g. "City of Palo Alto", "County of Orange")
    agency_loc = _extract_location_from_agency(agency)
    if agency_loc:
        return agency_loc

    return "California"


_STREET_RE = re.compile(
    r"\b(?:[A-Z0-9][\w'.]*\s+){1,3}(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|"
    r"Drive|Dr|Lane|Ln|Way|Highway|Hwy|Parkway|Pkwy)\b(?!\.?\s+Helena)\.?",
    re.IGNORECASE,
)


def _names_a_place(text: str) -> bool:
    """Whether extracted location text names a city, county or state.

    PDF extraction also returns street intersections and building names, which
    can't be matched to a contractor's work areas.
    """
    if re.search(r",\s*(?:[A-Z]{2}\b|California\b)", text) or re.search(r"\bCounty\b", text):
        return True
    rest = _STREET_RE.sub(" ", text)  # "Orange Avenue" is not Orange County
    return any(
        re.search(rf"\b{re.escape(name)}\b", rest, re.IGNORECASE)
        for name in (*CA_CITIES, *CA_COUNTIES)
    )


# ---------------------------------------------------------------------------
# Industry inference
# ---------------------------------------------------------------------------

_INDUSTRY_RULES: list[tuple[str, str]] = [
    (r"\bwanted\s+to\s+lease\b|\blease\s+(office|warehouse|space|property)\b|\b(nusf|rentable\s+square|leasable)\b", "Real Estate & Leasing"),
    (r"\b(software|saas|cloud|cyber\w*|data\s*base|network|telecom|it\s+consult|electronic.*system|computer|digital)\b", "IT Services"),
    (r"\b(janitorial|cleaning|custodial|sanitation|housekeeping)\b", "Facilities Maintenance"),
    (r"\b(hvac|heating|ventilation|cooling|plumbing|elevator|generator|preventive\s+maintenance|equipment\s+maintenance)\b", "Facilities Maintenance"),
    (r"\b(construction|building\s+construct|demolition|renovation|roofing|concrete|masonry|paving|asphalt|grading|excavation|siding)\b", "Construction"),
    (r"\b(road|highway|bridge|pavement|culvert|striping|high\s+friction)\b", "Construction"),
    (r"\b(hazardous\s+waste|waste\s+removal|disposal|remediation|abatement|contamination|environmental\s+test)\b", "Environmental Services"),
    (r"\b(landscaping|grounds|irrigation|vegetation|tree\s+trimming|pest\s+control|weed)\b", "Environmental Services"),
    (r"\b(courier|delivery|shipping|freight|towing|transportation\s+service|moving\s+service)\b", "Transportation"),
    (r"\b(vehicle|fleet|automotive|truck|bus|tractor|trailer)\b", "Equipment & Supplies"),
    (r"\b(medical|clinical|patient|hospital|nursing|pharmacy|bio.?hazardous|cytox)\b", "Healthcare"),
    (r"\b(treatment\s+services|rehabilitation|behavioral|mental\s+health|sex\s+offender|counseling|day\s+reporting)\b", "Social & Rehabilitation Services"),
    (r"\b(engineer|structural|civil|mechanical|geotechnical|survey|architect)\b", "Engineering"),
    (r"\b(security|guard|surveillance|patrol|alarm)\b", "Security"),
    (r"\b(fire\s+train|live\s+fire|emergency|fuel\s+reduction)\b", "Public Safety & Emergency"),
    (r"\b(legal|attorney|counsel|litigation|investigat)\b", "Legal Services"),
    (r"\b(food\s+service|bakery|kitchen|catering|vending)\b", "Food & Agriculture"),
    (r"\b(education|school|university|training|curriculum)\b", "Education"),
    (r"\b(consult|advisory|strategy|assessment|audit)\b", "Consulting"),
    (r"\b(supply|supplies|equipment|materials|procurement|furnish|rental)\b", "Equipment & Supplies"),
    (r"\b(research|laboratory|scientific|study)\b", "Research & Development"),
    (r"\b(printing|print|envelope|publishing)\b", "Manufacturing"),
    (r"\b(portable\s+toilet|refuse|recycling|trash|garbage)\b", "Environmental Services"),
    (r"\b(maintenance|repair)\b", "Facilities Maintenance"),
]

_DEPT_FALLBACKS: list[tuple[str, str]] = [
    ("transportation", "Transportation"),
    ("dot", "Transportation"),
    ("health", "Healthcare"),
    ("corrections", "Social & Rehabilitation Services"),
    ("rehab", "Social & Rehabilitation Services"),
    ("education", "Education"),
    ("parks", "Environmental Services"),
    ("forestry", "Environmental Services"),
    ("fish", "Environmental Services"),
    ("wildlife", "Environmental Services"),
    ("general services", "Facilities Maintenance"),
    ("technology", "IT Services"),
    ("statewide stpd", "IT Services"),
    ("military", "Public Safety & Emergency"),
    ("water", "Environmental Services"),
    ("veteran", "Healthcare"),
]


def infer_industry(agency: str, title: str = "", description: str = "") -> str:
    """Infer industry from text content, mirroring frontend logic."""
    text = f"{agency} {title} {description}".lower()

    for pattern, industry in _INDUSTRY_RULES:
        # Skip "security" match if "cyber" is present
        if industry == "Security" and "cyber" in text:
            continue
        if re.search(pattern, text):
            return industry

    dept = agency.lower()
    for keyword, industry in _DEPT_FALLBACKS:
        if keyword in dept:
            return industry

    return "Government Services"


# ---------------------------------------------------------------------------
# Capability inference REMOVED 2026-05-26.
#
# This file previously contained _CAP_RULES (29 regex patterns) and
# _INDUSTRY_FALLBACK_CAPS that assigned coarse-bucket capabilities to every
# RFP at scrape time. The system is now replaced by an LLM-based NAICS
# tagger in front_end/scripts/tag-rfp-naics.ts.
#
# Why the regex was retired:
#   - ~32% of tagged RFPs got wrong capabilities (audited 2026-05-25; see
#     conversation log). Failure modes were systematic, not random:
#       * "website" → Web Development (fired on boilerplate "see DGS website")
#       * "delivery" → Courier (fired on "service delivery")
#       * "instruction" → Training (fired on "instructions to bidders")
#       * "highway" → Road & Highway (fired on "California Highway Patrol")
#   - The closed 78-bucket capabilities taxonomy was too coarse for the
#     downstream matcher (matching-v2.ts now uses NAICS substitutability
#     via the hand-curated matrix in data/naics-substitutes.json).
#   - Wrong capability tags polluted the RFP embedding text used for
#     cosine matching.
#
# The capability tagging now happens server-side:
#   front_end/scripts/tag-rfp-naics.ts  →  rfp_cache.naics_codes + scope_summary
# That script runs on backfill and (TODO) should be wired into the
# post-scrape cron sync so new RFPs get tagged automatically.
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Estimated value extraction
# ---------------------------------------------------------------------------

_VALUE_RE = re.compile(
    r"\$\d[\d,]*(?:\.\d+)?\s*(?:(?:million|thousand|billion)\b|[KkMmBb]\b)?"
    r"(?:\s*[-\u2013]\s*\$?\d[\d,]*(?:\.\d+)?\s*(?:(?:million|thousand|billion)\b|[KkMmBb]\b)?)?",
    re.IGNORECASE,
)


def _approx_dollars(token: str) -> float:
    """Rough numeric lower bound for filtering out tiny document-fee amounts.

    Handles shared trailing units on ranges such as "$1-2 million" or "$1-$2M"
    where the unit suffix only appears on the upper bound.
    """
    parts = re.findall(
        r"(\d[\d,]*(?:\.\d+)?)\s*(million|thousand|billion|[kmb]\b)?",
        token,
        re.IGNORECASE,
    )
    if not parts:
        return 0.0
    first_num_str, first_suffix = parts[0]
    val = float(first_num_str.replace(",", ""))
    suffix = first_suffix.lower()
    if not suffix and len(parts) > 1:
        second_val = float(parts[-1][0].replace(",", ""))
        # Only inherit trailing unit when lower <= upper (e.g. "$1-2 million");
        # mixed-unit fee ranges like "$50-$1K" have 50 > 1 and must not become $50K.
        if val <= second_val:
            suffix = parts[-1][1].lower()
    if suffix in ("m", "million"):
        val *= 1_000_000
    elif suffix in ("k", "thousand"):
        val *= 1_000
    elif suffix in ("b", "billion"):
        val *= 1_000_000_000
    return val


def extract_estimated_value(description: str) -> str:
    if not description:
        return "TBD"
    for m in _VALUE_RE.finditer(description):
        raw = m.group(0).strip()
        # Ignore tiny fee/deposit amounts like "$25" or "$50"
        if _approx_dollars(raw) >= 1000:
            return raw
    return "TBD"


# ---------------------------------------------------------------------------
# Main normalize function
# ---------------------------------------------------------------------------

def normalize_event(
    raw: RawScrapedEvent,
    extraction: Optional[AttachmentExtraction] = None,
) -> EnrichedEvent:
    """
    Transform a RawScrapedEvent (+ optional attachment extraction) into
    an EnrichedEvent ready for the frontend.
    """
    industry = infer_industry(raw.issuing_agency, raw.title, raw.description)
    # Capabilities are no longer tagged at scrape time — see comment above
    # the removed infer_capabilities. The LLM tagger in front_end/scripts/
    # tag-rfp-naics.ts populates rfp_cache.naics_codes + scope_summary
    # after this pipeline lands in the DB.
    capabilities: list[str] = []

    # Location: prefer extraction data, fall back to text inference
    # An official place of performance beats both, unless it only names the state.
    location = "California"
    work_location = raw.raw_metadata.get("work_location")
    extracted_location = next(
        (d for d in (extraction.location_details if extraction else []) if _names_a_place(d)), None
    )
    if work_location and "," in work_location:
        location = work_location
    elif extracted_location:
        location = extracted_location
    else:
        location = extract_location(raw.title, raw.description, raw.issuing_agency)

    # Value: prefer extraction, fall back to text
    estimated_value = "TBD"
    if extraction and extraction.contract_value_estimate:
        estimated_value = extraction.contract_value_estimate
    else:
        estimated_value = extract_estimated_value(raw.description)

    # Build attachment rollup if extraction exists
    attachment_rollup = None
    if extraction:
        attachment_rollup = {
            "summary": extraction.key_requirements_summary,
            "text": extraction.attachment_text_rollup,
            "pdfsProcessed": extraction.pdfs_processed,
        }

    # Scrapers stash mirror records in raw_metadata['mirrored_attachments']
    # whenever they upload a PDF body to our S3 bucket. Convert to typed
    # model entries for the EnrichedEvent; tolerate missing fields so a
    # half-populated stash doesn't crash normalization.
    mirrored_raw = raw.raw_metadata.get("mirrored_attachments") or []
    mirrored: list[MirroredAttachment] = []
    for m in mirrored_raw:
        if not isinstance(m, dict):
            continue
        s3_key = m.get("s3_key")
        filename = m.get("filename")
        if not s3_key or not filename:
            continue
        mirrored.append(
            MirroredAttachment(
                filename=filename,
                s3_key=s3_key,
                original_url=m.get("original_url"),
            )
        )

    # Merge authoritative source-provided NAICS / set-asides (e.g. SAM.gov) with LLM extraction
    official_naics = [str(c).strip() for c in raw.raw_metadata.get("naics_codes") or []]
    naics_codes: list[str] = []
    for code in official_naics + (extraction.naics_codes if extraction else []):
        c = str(code).strip()
        if c and c not in naics_codes:
            naics_codes.append(c)

    # When the agency states the set-aside (or that there is none), that settles
    # it. PDFs often mention set-aside programs that don't restrict this bid.
    official_set_asides = raw.raw_metadata.get("set_aside_types")
    set_aside_types: list[str] = []
    for sa in (
        official_set_asides
        if official_set_asides is not None
        else (extraction.set_aside_types if extraction else [])
    ):
        s = str(sa).strip()
        if s and s not in set_aside_types:
            set_aside_types.append(s)

    return EnrichedEvent(
        id=make_event_id(raw.source_id, raw.source_event_id),
        source_id=raw.source_id,
        source_event_id=raw.source_event_id,
        source_url=raw.source_url,
        title=raw.title.replace("\u00bf", "\u2013"),  # fix encoding artifact
        description=raw.description[:2000],
        agency=raw.issuing_agency,
        location=location,
        deadline=raw.due_date or "",
        estimated_value=estimated_value,
        industry=industry,
        procurement_type=raw.procurement_type,
        naics_codes=naics_codes,
        official_naics_codes=official_naics,
        official_set_asides=official_set_asides,
        official_location=work_location,
        extracted_location=extracted_location,
        capabilities=capabilities,
        certifications=extraction.certifications_required if extraction else [],
        licenses_required=extraction.licenses_required if extraction else [],
        incumbent_vendor=extraction.incumbent_vendor if extraction else None,
        incumbent_contract_end=extraction.incumbent_contract_end if extraction else None,
        contact=raw.contact,
        attachment_urls=raw.attachment_urls,
        mirrored_attachments=mirrored,
        clearances_required=extraction.clearances_required if extraction else [],
        set_aside_types=set_aside_types,
        deliverables=extraction.deliverables if extraction else [],
        contract_duration=extraction.contract_duration if extraction else None,
        evaluation_criteria=extraction.evaluation_criteria if extraction else [],
        attachment_rollup=attachment_rollup,
        posted_date=raw.posted_date,
        scraped_at=raw.scraped_at,
        prospective_bidders=raw.prospective_bidders,
        bid_results=raw.bid_results,
        award=raw.award,
        key_dates=extraction.key_dates if extraction else KeyDates(),
    )
