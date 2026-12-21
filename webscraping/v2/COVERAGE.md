# Coverage by Source

_Last checked against the code on 2026-12-21. Counts of live events and
agencies are dated where they appear; they were not re-measured._

What each scraper actually populates on `EnrichedEvent`. "Empty" means
the field stays at its zero value (`[]`, `None`, or `""`) because the
source either doesn't expose the data, requires auth we don't have, or
the relevant scraper step hasn't been wired up.

The heterogeneity matters for matching: an RFP from Cal eProcure has
LLM-extracted requirements in `licenses_required` / `naics_codes`, while
an otherwise similar RFP from PlanetBids has those fields empty or thin but
has rich `prospective_bidders` / `bid_results` instead. A SAM.gov notice
carries NAICS codes and set-asides the agency published itself.

## At-a-glance

| Source | Sites | Auth | PDFs | Market intel | Status |
|---|---|---|---|---|---|
| **Cal eProcure** | 1 (state-level, 4,013 events in the manifest on 2026-12-21, 42 with a deadline still ahead; ~530 when counted 2026-05-07) | None needed | Inline download via `page.context.request.get`, mirrored to S3 | — | **Active.** Full scrape ~5 h (as of 2026-04-16). |
| **PlanetBids** | 41 portals in code (Pasadena removed; migrated to OpenGov) + S3 dynamic registry | Shared cross-portal vendor login (Secrets Manager) | Not collected. Private documents are gated per bid, and the Documents-tab download path only runs for agencies flagged `vendor_registered`; none are flagged. See notes below. | ✓ Prospective Bidders / Bid Results / Awards | **Active, but hidden in the app** (`front_end/src/lib/rfp-source-visibility.ts`, since 2026-05-25). `--include-awarded` adds historical archive. |
| **BidSync / Periscope** | 15 agencies (1 Advanced Search, site `bidsync_all_ca`) | None | Detail pages require login (not scraped) | — | Active; search-result metadata only. |
| **OpenGov Procurement** | 9 code seeds + S3 dynamic registry (111 CA agencies in the registry, 94 with a manifest, as of 2026-12-21) | None expected for read-only public bids | ✓ Direct download from `attachment.url` returned by the detail API | — | **Active.** Direct JSON API at `api.procurement.opengov.com` (no Cloudflare on that host). Two-step scrape: `POST /api/v1/government/{slug}/project/public` for the listing, then `GET /api/v1/project/{id}` per row for full description + attachments + contact. A full scrape pages through the listing until a page has no open rows. ScrapingBee not in path. |
| **Bonfire Procurement** | 16 CA portals in code (LAWA, MTC, EMWD, ACWD, EGUSD, MST, AC Transit, Alameda/Solano/Yolo Counties, Oakland, Irvine, OUSD, LACCD, Omnitrans, CalWater) + S3 dynamic registry | None needed | Public opportunity URLs (`*.bonfirehub.com/opportunities/{id}`) | — | **Active.** Direct unauthenticated JSON API (`PublicPortal/getOpenPublicOpportunitiesSectionData` + optional `getPastPublicOpportunitiesSectionData`) with department resolution. Listing metadata only: the description is assembled from title, reference ID, department, agency, location and close date, and that text is what the LLM sees. |
| **SAM.gov (Federal — CA)** | 1 (`sam_gov_ca`, Place of Performance = California) | Free `SAM_GOV_API_KEY` (env var or Secrets Manager `civitas/scraping/sam_gov`) | ✓ `resourceLinks` attachment URLs | ✓ Native `award` object when `--include-awarded` is used | **Active (requires key; without one the run fails).** Official GSA Opportunities Public API v2 (`api.sam.gov/opportunities/v2/search`) with native 6-digit NAICS, federal set-aside types, primary contacts, and CA Place of Performance. |
| **LA RAMP** | 1 (`la_ramp`; 186 open bids as of 2026-12-21 from City of LA, LA County, LADWP, LAUSD, Port of LA) | None needed | Not scraped; the bid page needs a free RAMP account | — | **Active.** Reads the city's CC0 open dataset (`data.lacity.org`, `hf3r-utnq`, hourly refresh) in one request. Title, agency, type, category and dates only, so requirements are unknown and LLM enrichment is skipped. LAWA rows and rows titled as cancelled are left out (LAWA is covered by `bonfire_lawa`). LA County rows are cross-posts and may not be the county's full list. Always run as a full scrape, so bids missing from the dataset are marked closed. |
| **Spec-driven** | Whatever is in S3 `spec_sites/` (none in code) | Per spec | JSON-API specs download attachment PDFs for text (up to 12 per event) | — | Depends on what the investigation agent has onboarded. Not covered in the matrix below. |
| **Agentic (SF City)** | 1 | n/a | n/a | n/a | **Disabled in registry.** SF URL is 404. |

LLM enrichment provider: Claude Haiku 4.5 (default) with prompt
caching on the system prompt, with automatic key-aware fallback to
OpenAI (`gpt-4o-mini`, `LLM_PROVIDER=openai`) and Groq
(`llama-3.1-8b-instant`, `LLM_PROVIDER=groq`). Events without PDFs but
with substantive descriptions (≥120 chars, e.g. PlanetBids) run
through description-only LLM enrichment, unless the scraper sets
`skip_description_enrichment` (LA RAMP does). An event whose attachments,
official set-asides and description are unchanged keeps its previous
extraction instead of being sent to the LLM again. `certifications_required`
stays distinct from `licenses_required` — see README for the rule.

## Field population matrix

Rows are `EnrichedEvent` fields; columns are sources.
✓ = populated when data exists on source · ◐ = sometimes populated · ✗ = always empty / not extracted.

**OpenGov** column reflects what the direct JSON API returns. Most
fields populate; the few exceptions are noted inline. The Agentic column is
omitted because its only site is disabled.

| Field | Cal eProcure | PlanetBids | BidSync | OpenGov | Bonfire | LA RAMP | SAM.gov |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| **Identity** | | | | | | | |
| `id`, `source_id`, `source_event_id`, `source_url` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (`noticeId`) |
| **Status tracking** | | | | | | | |
| `status`, `first_seen_at`, `last_seen_at`, `closed_at` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| **Core fields** | | | | | | | |
| `title` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `description` | ✓ | ✓ (detail page) | ✗ | ✓ (`summary` field) | ◐ (assembled from listing fields) | ◐ (assembled from listing fields) | ◐ (listing fields, plus the notice text when the API returns it inline) |
| `agency` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (`fullParentPathName`) |
| `procurement_type` | ✓ | "Bid" (default) | "Bid" unless a type keyword is found | ✓ (parsed from `financialId`) | ✓ (parsed from reference ID or title, default "RFP") | ◐ (dataset type, else title keywords) | ✓ (mapped from notice type) |
| `posted_date` | ✓ | ✓ (when present) | ◐ (first date in the row) | ✓ (`releaseProjectDate`) | ✓ (`DateOpen`) | ✓ (`bidpost`) | ✓ (`postedDate`) |
| `deadline` (due_date) | ✓ | ✓ | ✓ | ✓ (`proposalDeadline`) | ✓ (`DateClose`, UTC) | ✓ (`closedate`, UTC) | ✓ (`responseDeadLine`) |
| **Contact** | | | | | | | |
| `contact.name` | ✓ | ✓ (detail page) | ✗ | ✓ (`contactDisplayName`) | ✗ | ✗ | ✓ (primary point of contact) |
| `contact.email` | ✓ | ✓ (detail page) | ✗ | ✓ (`contactEmail`) | ✗ | ✗ | ✓ |
| `contact.phone` | ✓ | ✓ (detail page) | ✗ | ✓ (`contactPhoneComplete`) | ✗ | ✗ | ✓ |
| **Attachments** | | | | | | | |
| `attachment_urls` | ✓ (session-bound URLs) | ✗ in practice (gated per bid) | ✗ | ✓ (public S3 URLs from API) | ✗ | ✗ | ✓ (`resourceLinks`) |
| `mirrored_attachments` (our S3 copies) | ✓ | ✗ in practice | ✗ | ✓ | ✗ | ✗ | ◐ (when the link downloads without auth) |
| **Inferred (regex/text)** | | | | | | | |
| `industry`, `location`, `estimated_value` | ✓ | ✓ (from title+desc) | ◐ (title only) | ✓ (from title+summary) | ◐ (title + agency location) | ◐ (title + department) | ✓ |
| `capabilities` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| **Published by the agency** | | | | | | | |
| `official_naics_codes` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ |
| `official_set_asides` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ (`[]` = unrestricted) |
| `official_location` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ (place of performance) |
| **LLM-extracted (PDFs or ≥120-char description)** | | | | | | | |
| `naics_codes` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ✓ (official, plus extracted) |
| `certifications` (RFP-required) | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| `licenses_required` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| `clearances_required` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| `set_aside_types` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ✓ (official value wins when stated) |
| `deliverables` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| `evaluation_criteria` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| `contract_duration` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| `key_dates` (Q&A, pre-bid, site visit, award, contract start/end) | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| `extracted_location` | ◐ | ◐ | ✗ | ◐ | ◐ | ✗ | ◐ |
| `attachment_rollup` (text snippet) | ✓ | ◐ (description rollup) | ✗ | ✓ | ◐ (description rollup) | ✗ | ◐ |
| `incumbent_vendor` / `incumbent_contract_end` | ✓ | ◐ (from description) | ✗ | ✓ | ◐ (thin) | ✗ | ◐ |
| **Market intel** | | | | | | | |
| `prospective_bidders[]` | ✗ | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ |
| `bid_results[]` (closed bids) | ✗ | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ |
| `award` (awarded bids) | ✗ | ✓ | ✗ | ✗ | ✗ | ✗ | ◐ (award notices, `--include-awarded` only) |
| **Source-specific (raw_metadata stash; not written to the manifest)** | | | | | | | |
| `categories` | ✗ | ✓ (NAICS-like) | ✗ | ✗ | ✗ | ✓ (single `category`) | ✗ |
| `public_documents` (filename list) | ✗ | ◐ (Documents-tab heuristic broken on most portals) | ✗ | ✗ | ✗ | ✗ | ✗ |
| `org_name_raw` | ✗ | ✗ | ✓ | ✗ | ✗ | ✗ | ✗ |

Notes on the matrix:

- `capabilities` is always `[]`. Scrape-time capability tagging was removed
  on 2026-05-26; the app tags RFPs after they reach Postgres.
- "Thin" for Bonfire means the LLM only sees a description assembled from
  listing fields, so most requirement fields come back empty.
- SAM.gov's ◐ fields depend on whether the `resourceLinks` documents can be
  downloaded without authentication, which has not been verified here, and
  on how much text the notice carries.

## Per-source typical EnrichedEvent

These are illustrative shapes — only the fields likely to be populated
for a representative event from each source. Empty fields are omitted
for readability.

### Cal eProcure (state-level, full pipeline)

The strongest data source — PDFs download inline (via
`page.context.request.get` against the session-bound href) and feed
Claude Haiku 4.5 for structured extraction. Each PDF is also copied to our
bucket, because the portal's download links stop working when the scraping
session ends.

```json
{
  "id": "caleprocure-a3b2c1d4e5f6",
  "source_id": "caleprocure",
  "source_event_id": "3600/0000037948",
  "source_url": "https://caleprocure.ca.gov/...",
  "status": "open",
  "title": "Janitorial Services for Department of General Services",
  "description": "The Department of General Services seeks janitorial...",
  "agency": "Department of General Services",
  "procurement_type": "RFP",
  "posted_date": "2026-04-15",
  "deadline": "2026-05-30",
  "contact": {
    "name": "Jane Procurement",
    "email": "jane.p@dgs.ca.gov",
    "phone": "916-555-0100"
  },
  "attachment_urls": [
    "https://caleprocure.ca.gov/.../RFP_3600-37948.pdf",
    "https://caleprocure.ca.gov/.../Attachment_A_Spec.pdf"
  ],
  "mirrored_attachments": [
    {
      "filename": "RFP_3600-37948.pdf",
      "s3_key": "scrapes/v2/attachments/caleprocure-a3b2c1d4e5f6/RFP_3600-37948.pdf",
      "original_url": "https://caleprocure.ca.gov/.../RFP_3600-37948.pdf"
    }
  ],
  "industry": "Facilities Maintenance",
  "capabilities": [],
  "location": "Sacramento, CA",
  "estimated_value": "$2.4M",

  // LLM-extracted (the "win" of inline PDF access)
  "naics_codes": ["561720"],
  "certifications": ["DBE", "Small Business (SB)", "DIR Registration"],
  "licenses_required": ["California Contractor License"],
  "clearances_required": ["DOJ Live Scan"],
  "set_aside_types": ["Small Business"],
  "deliverables": ["Daily janitorial services", "Quarterly deep clean"],
  "evaluation_criteria": ["Cost (40%)", "Experience (30%)", "References (30%)"],
  "contract_duration": "36 months with 2 one-year options",
  "incumbent_vendor": "ABC Cleaning Services Inc.",
  "incumbent_contract_end": "2026-06-30",
  "key_dates": {
    "qa_deadline": {
      "value": "2026-05-15T17:00",
      "snippet": "Questions are due by 5:00 PM on May 15, 2026"
    },
    "prebid_meeting_at": null
    // ... qa_response_date, site_visit_at, award_date, contract_start, contract_end
  },

  "attachment_rollup": {
    "summary": "Janitorial services for state office buildings...",
    "text": "...",
    "pdfsProcessed": ["RFP_3600-37948.pdf", "Attachment_A_Spec.pdf"]
  },

  // Market intel — empty (Cal eProcure doesn't have these tabs)
  "prospective_bidders": [],
  "bid_results": [],
  "award": null
}
```

### PlanetBids (open bid, with vendor login)

Strong on market intel, weak on requirements (PDFs gated). Hidden from the
app's user-facing pages since 2026-05-25.

```json
{
  "id": "planetbids_san_diego-123abc456def",
  "source_id": "planetbids_san_diego",
  "source_event_id": "139554",
  "source_url": "https://vendors.planetbids.com/portal/17950/bo/bo-detail/139554",
  "status": "open",
  "title": "Janitorial Services 10090204-26-E",
  "description": "City of San Diego seeks janitorial services contractor...",
  "agency": "City of San Diego",
  "procurement_type": "Bid",
  "deadline": "04/29/2026",
  "contact": {
    "name": "Maria Buyer",
    "email": "mbuyer@sandiego.gov",
    "phone": "619-555-0100"
  },

  // attachment_urls is empty — private documents are gated per bid
  "attachment_urls": [],

  "industry": "Facilities Maintenance",
  "capabilities": [],
  "location": "San Diego, CA",
  "estimated_value": "TBD",

  // No PDFs accessible. These are filled only with what the LLM can read
  // from the description (when it is at least 120 characters), so they are
  // often empty, as shown here.
  "naics_codes": [],
  "certifications": [],
  "licenses_required": [],
  "clearances_required": [],
  "set_aside_types": [],
  "deliverables": [],
  "evaluation_criteria": [],
  "contract_duration": null,
  "incumbent_vendor": null,
  "incumbent_contract_end": null,
  "attachment_rollup": null,

  // The "win" of PlanetBids — market intel
  "prospective_bidders": [
    {
      "vendor": {
        "name": "3H & 3H Inc.",
        "address": "P.O. Box 247",
        "city": "Buford",
        "state": "Georgia",
        "zip_code": "30515",
        "contact_name": "Kristina Woo",
        "phone": "404-820-8338",
        "email_redacted": "k**********o@3h3h.net",
        "certifications": ["MBE", "Asian", "DTSg"],
        "fingerprint": null
      },
      "classification": "Bidder",
      "pre_bid_attendee": false
    }
    // ... 121 more prospective bidders
  ],

  "bid_results": [],   // empty — bid still open
  "award": null         // empty — no award yet
}
```

### PlanetBids (awarded bid, --include-awarded)

Adds bid_results and award.

```json
{
  "id": "planetbids_san_diego-789xyz...",
  "source_id": "planetbids_san_diego",
  "source_event_id": "138240",
  "source_url": "https://vendors.planetbids.com/portal/17950/bo/bo-detail/138240",
  "status": "open",  // note: "Awarded" status events are still tracked as OPEN until removed from the listing
  "title": "Sunset Cliffs Devonshire Series Circuit Upgrade K-26-2468-DBB-3",
  "agency": "City of San Diego",
  "deadline": "...",

  // Same RFP-requirements pattern: empty, since PDFs gated
  "naics_codes": [],
  "licenses_required": [],
  "certifications": [],

  // Market intel — populated
  "prospective_bidders": [/* 26 entries */],

  "bid_results": [
    {
      "vendor": {
        "name": "Select Electric, Inc.",
        "address": "1700 E. Via Burton",
        "city": "Anaheim",
        "state": "California",
        "zip_code": "92806",
        "contact_name": "Landon Smith",
        "phone": "619-460-6060",
        "certifications": ["MBE", "MALE", "LAT", "CADIR"]
      },
      "amount_cents": 119065000,
      "amount_display": "$1,190,650.00",
      "responsive": false
    },
    {
      "vendor": { "name": "HMS Construction", "city": "Vista", /* ... */ },
      "amount_cents": 127500000,
      "amount_display": "$1,275,000.00",
      "responsive": true
    }
    // ...
  ],

  "award": {
    "vendor": null,                    // not yet structurally extracted
    "amount_cents": null,              // populated when finalized
    "amount_display": null,
    "awarded_date": null,
    "raw_text": "Award information has not been made public..." // or actual award text
  }
}
```

### BidSync / Periscope

The thinnest source — search-result metadata only.

```json
{
  // Events are attributed to the matched agency, but all of them are stored
  // in the bidsync_all_ca manifest.
  "id": "bidsync_long_beach-...",
  "source_id": "bidsync_long_beach",
  "source_event_id": "2134567",   // the bidid from the result link
  "source_url": "https://www.bidsync.com/bidsync-app-web/vendor/links/BidDetail.xhtml?bidid=2134567",
  "status": "open",
  "title": "City Hall HVAC Replacement",
  "agency": "City of Long Beach",
  "deadline": "05/15/2026",
  "posted_date": "04/20/2026",    // first date found in the result row, if any
  "procurement_type": "Bid",      // default; a type keyword in the row replaces it
  "description": "",              // detail page requires login
  "contact": { "name": null, "email": null, "phone": null },

  // Inferred from title only
  "industry": "Facilities Maintenance",
  "capabilities": [],
  "location": "Long Beach, CA",
  "estimated_value": "TBD",

  // Everything below is empty
  "attachment_urls": [],
  "naics_codes": [], "certifications": [], "licenses_required": [],
  "prospective_bidders": [], "bid_results": [], "award": null
}
```

### OpenGov (Pasadena and beyond)

Fully active via the direct JSON API. The customer-facing portal at
`procurement.opengov.com` is fronted by Cloudflare, but
`api.procurement.opengov.com` is wide open: no challenge, no auth.
Two-step scrape:

1. `POST /api/v1/government/{slug}/project/public` returns
   `{count, rows[]}` — each row has `id`, `financialId`, `title`,
   `summary`, `status`, `proposalDeadline`, `releaseProjectDate`,
   `department`, `government`. The orchestrator's
   `batch_offset`/`batch_size` map to the API's `page`/`limit`.

2. `GET /api/v1/project/{id}` per row returns the full project (~149
   keys) including `attachments[]` (each with a public S3 download
   `url`) and the flat contact field set (`contactEmail`,
   `contactPhone`, `contactDisplayName`, etc.).

Attachment PDFs download with plain `requests.get` and feed into the
existing PyMuPDF + Claude Haiku enrichment pipeline. ScrapingBee is
not in the OpenGov path.

The listing's `status=open` filter still returns rows whose own status is
`review` or `closed`; those are dropped, since their detail endpoint returns
404. A full scrape reads 50 rows a page until a page has no open rows.

### Bonfire

Listing metadata from the public portal API. No documents, no contact.

```json
{
  "id": "bonfire_mtc-...",
  "source_id": "bonfire_mtc",
  "source_event_id": "RFP-2026-014",          // ReferenceID, else ProjectID
  "source_url": "https://mtc.bonfirehub.com/opportunities/123456",
  "status": "open",
  "title": "On-Call Transportation Planning Services",
  "description": "Solicitation: On-Call Transportation Planning Services\nReference ID: RFP-2026-014\nDepartment: ...\nIssuing Agency: Metropolitan Transportation Commission (MTC)\nLocation: San Francisco, CA\nClose Date (UTC): 2027-01-15T22:00:00Z",
  "agency": "Metropolitan Transportation Commission (MTC)",
  "procurement_type": "RFP",
  "posted_date": "2026-12-01T17:00:00Z",
  "deadline": "2027-01-15T22:00:00Z",
  "contact": { "name": null, "email": null, "phone": null },
  "attachment_urls": [],
  "location": "San Francisco, CA",

  // The LLM only sees the assembled description above
  "naics_codes": [], "certifications": [], "licenses_required": [],
  "prospective_bidders": [], "bid_results": [], "award": null
}
```

### LA RAMP

One row per open bid from the city's open dataset. Requirements are unknown.

```json
{
  "id": "la_ramp-...",
  "source_id": "la_ramp",
  "source_event_id": "212345",                // rampid
  "source_url": "https://www.rampla.org/...", // bid page; documents need a RAMP account
  "status": "open",
  "title": "Street Tree Maintenance Services",
  "description": "Solicitation: Street Tree Maintenance Services\nIssuing Agency: City of Los Angeles - Public Works\nCategory: ...\nLocation: Los Angeles, CA",
  "agency": "City of Los Angeles - Public Works",
  "procurement_type": "RFP",
  "posted_date": "2026-12-01T08:00:00Z",
  "deadline": "2027-01-14T20:00:00Z",
  "attachment_urls": [],

  // LLM enrichment is skipped for this source
  "naics_codes": [], "certifications": [], "licenses_required": [],
  "attachment_rollup": null
}
```

Titles from LA County rows end in " - Closing: ..."; that suffix is removed.
A row with a title or link missing is kept as its last good record instead
of being closed.

### SAM.gov (federal, place of performance in California)

The only source where the agency itself publishes NAICS codes and set-asides.

```json
{
  "id": "sam_gov_ca-...",
  "source_id": "sam_gov_ca",
  "source_event_id": "0a1b2c...",             // noticeId
  "source_url": "https://sam.gov/opp/0a1b2c.../view",
  "status": "open",
  "title": "Base Operations Support Services",
  "description": "Solicitation: Base Operations Support Services\nSolicitation Number: ...\nIssuing Agency: Dept Of Defense - ...\nPlace of Performance: San Diego, CA\nNAICS: 561210\nSet-Aside: Total Small Business Set-Aside\nResponse Deadline: ...",
  "agency": "Dept Of Defense - ...",
  "procurement_type": "RFP",                   // Presolicitation, RFI, Special Notice, Award
  "contact": { "name": "...", "email": "...", "phone": "..." },
  "attachment_urls": ["https://sam.gov/.../download"],     // resourceLinks, as returned by the API

  "naics_codes": ["561210"],
  "official_naics_codes": ["561210"],
  "set_aside_types": ["Total Small Business Set-Aside"],
  "official_set_asides": ["Total Small Business Set-Aside"],   // [] = unrestricted, null = not stated
  "location": "San Diego, CA",
  "official_location": "San Diego, CA",

  "award": null                                // populated on award notices with --include-awarded
}
```

### Agentic (SF City)

Disabled in the registry. SF's contracting opportunities URL is a 404.
(LA City moved from `labavn.org` to RAMP and is covered by `la_ramp`.)
Re-onboard once a working listing URL is confirmed, either by re-enabling
the entry or through `mode=investigate_and_onboard`.

## Why fields are empty

| Reason | Affected | Possible unblock |
|---|---|---|
| **PlanetBids gated docs require per-bid Prospective Bidder registration** | `public_documents` (for `*`-marked rows), `attachment_urls`, and anything in the LLM-extracted fields that the detail-page description does not state, for all PlanetBids events | Per-agency vendor registration alone does NOT unlock private docs — clicking "Download" opens a "Become a Prospective Bidder" modal for each bid. Automating PB-status is a ToS / disclosure issue (Civitas would appear in every bid's prospective_bidders tab). Pragmatic answer: live with PlanetBids = market intel plus description-only extraction, and rely on Cal eProcure and OpenGov for document-based RFP fields. PlanetBids RFPs are hidden in the app for this reason. |
| **BidSync detail pages require login** | `description`, `contact`, `attachment_urls` and downstream LLM fields for all BidSync events | Investigate vendor-account creation; or ToS questions; or skip in favour of agency-direct sources |
| **Bonfire and LA RAMP expose listing metadata only** | `contact`, `attachment_urls` and document-based fields for all Bonfire and LA RAMP events | Bonfire: fetch the opportunity detail page (not built). LA RAMP: documents need a free RAMP account. |
| **Capability tagging moved out of the scraper** | `capabilities` for every source | Intended; the app tags RFPs after they reach Postgres |
| **Agentic scraper disabled** | All fields for SF City | Re-onboard once a working listing URL is confirmed |
| **Source doesn't expose the data** (Cal eProcure has no Prospective Bidders tab) | `prospective_bidders`, `bid_results`, `award` for Cal eProcure | Not unblock-able; intrinsic to the source |

## Implications for matching

Match scoring should treat empty fields as **unknown, not zero**. Examples:

- A Cal eProcure RFP with `licenses_required: ["CSLB Class A"]` should match contractors holding that license. A PlanetBids RFP with `licenses_required: []` should *not* be penalized — we just don't know.
- A PlanetBids RFP with `bid_results: [...prior winners...]` enables "vendor likely to win again" signals. A Cal eProcure RFP without these can't surface that signal.
- The matcher should be aware of which source an event came from and adjust signal weights accordingly — not assume parity across sources.
- `official_naics_codes`, `official_set_asides` and `official_location` are what the agency published (SAM.gov today). They are kept apart from LLM-extracted values so an extraction cannot replace them. For set-asides, `null` means not stated and `[]` means unrestricted.
