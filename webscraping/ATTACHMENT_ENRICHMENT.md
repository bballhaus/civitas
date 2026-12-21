## Attachment Enrichment for RFP Matching (v1 — legacy)

> **Status:** This document describes the **v1** Cal-eProcure-only pipeline
> (`webscraping/cal_eprocure_store.py` + `webscraping/extract_attachments.py`).
> The production system is now **v2** — see [webscraping/v2/README.md](v2/README.md)
> for the multi-source pipeline (Cal eProcure, PlanetBids, BidSync, OpenGov,
> Bonfire, LA RAMP, SAM.gov), AWS Lambda deployment, the PyMuPDF + Claude
> Haiku 4.5 enrichment path, and Postgres `rfp_cache` integration. The v1
> scripts here are retained for one-off historical reprocessing of Cal eProcure
> data only. Nothing in production runs them.

### What v2 does instead (checked against the code 2026-12-21)

Every part of this design now lives in `webscraping/v2/`, and most of it changed
on the way:

| v1 (this document) | v2 | Where |
|---|---|---|
| Separate extraction pass run by hand after a scrape | Enrichment runs inside each scrape, per event | `_enrich_or_carry_forward` in `v2/orchestrator/runner.py` |
| PDFs read back from `scrapes/caleprocure/attachments/` in S3 | Text is extracted while the scraper still holds the session, since Cal eProcure download links expire with it. PDFs are also mirrored to `scrapes/v2/attachments/{event_id}/` | `v2/scrapers/caleprocure.py`, `v2/pipeline/attachments_mirror.py` |
| `pdfplumber` | PyMuPDF | `extract_text_from_pdf` in `v2/pipeline/enrich.py` |
| Groq `llama-3.1-8b-instant` only | Claude Haiku 4.5 by default, with OpenAI and Groq as fallbacks (`LLM_PROVIDER`) | `call_llm` in `v2/pipeline/enrich.py` |
| Skip events that already have an extraction; `--force` to redo | Carry the prior extraction forward only when it is healthy and the attachments, official set-asides and description are unchanged | `v2/orchestrator/runner.py` |
| Certifications and contractor licenses in one list | `certifications_required` and `licenses_required` are separate | `v2/pipeline/enrich.py`, `v2/models.py` |
| No dates, no incumbent | Adds `key_dates` (Q&A, pre-bid, site visit, award, contract start/end) and incumbent vendor and contract end | `v2/models.py` |
| No description fallback | Events without PDFs are enriched from a description of 120+ characters | `build_description_enrichment_text` in `v2/pipeline/enrich.py` |
| Results in `attachment_extractions.json`, merged by the frontend | Results are written into each event in `scrapes/v2/manifests/{source_id}/latest.json` | `v2/pipeline/normalize.py` |

The filename priority rules, the 15,000-character truncation, the multi-PDF
merge and the Groq rate-limit retry carried over unchanged.

The v2 runner still writes `scrapes/caleprocure/all_events.json` and
`scrapes/caleprocure/attachment_extractions.json` after each Cal eProcure run
(`upload_legacy_format` in `v2/orchestrator/runner.py`). Running the v1
script would overwrite that second file. The only remaining reader of either
file is the offline analysis script `front_end/scripts/analyze-matching.cjs`.

The rest of this document is the original v1 description. It explains how to enrich scraped RFP events with structured metadata extracted from PDF attachments stored in S3.

The v1 extraction script reads PDFs from S3, extracts text with `pdfplumber`, sends it to Groq LLM for structured extraction, and uploads results back to S3. The frontend `/api/events` route merges extraction data with base events.

### What gets extracted

For each event's PDF attachments, the script produces:
- NAICS codes
- Certifications required (e.g., contractor licenses, DIR registration)
- Clearances required (e.g., Live Scan, background check)
- Set-aside types (e.g., Small Business, DVBE)
- Capabilities required
- Contract value estimate and duration
- Location details
- Deliverables and evaluation criteria
- Key requirements summary
- Raw text rollup (for downstream LLM features like Capabilities Analysis)

---

## Running the extraction

### Prerequisites

- AWS credentials with access to the `civitas-ai` S3 bucket
- A Groq API key (paid tier recommended to avoid rate limits)
- Python 3.10+ with dependencies: `boto3`, `pdfplumber`, `groq`, `python-dotenv`, `tqdm`. Only `boto3` is in `webscraping/requirements.txt`; install the rest by hand.

Set credentials in your shell. The script only loads a `.env` from `back_end/.env`, and the Django backend that held it has been removed, so shell variables are the practical route. `AWS_STORAGE_BUCKET_NAME` must be set: the script's built-in default is `civitas-uploads`, not `civitas-ai`.
```
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_STORAGE_BUCKET_NAME=civitas-ai
GROQ_API_KEY=...
```

### Commands

```bash
# Process all events (skips already-extracted ones)
python webscraping/extract_attachments.py

# Process a single event
python webscraping/extract_attachments.py --event 3600/0000037663

# Dry run — list events and their PDFs without processing
python webscraping/extract_attachments.py --dry-run

# Force re-process everything (ignores existing extractions)
python webscraping/extract_attachments.py --force
```

### How it works

1. **Resume support**: Downloads existing extractions from S3 first (authoritative source), merges with any local file, and skips already-processed events
2. **PDF priority filtering**: Classifies attachments by filename into high priority (Specification, Bid, SOW, RFP), medium (Addendum, Agreement, Attachment), and skip (Drawing, Job Walk, Photo). High-priority PDFs are processed first.
3. **Text extraction**: Uses pdfplumber to extract text from each qualifying PDF (truncated to 15,000 chars)
4. **LLM extraction**: Sends text to Groq (llama-3.1-8b-instant) with a structured prompt requesting JSON output
5. **Multi-PDF merge**: If an event has multiple qualifying PDFs, extractions are merged (lists are unioned, scalars take first non-null value)
6. **Rate limit handling**: Automatically retries on 429 errors with exponential backoff, parsing wait times from Groq error messages
7. **Incremental save**: Saves to local file after each event and uploads final results to S3. The local file is `webscraping/attachment_extractions.json`, which is tracked in git, so a run shows up as a change to that file.

### S3 data layout (v1, Cal eProcure only)

```
civitas-ai/
├── scrapes/caleprocure/
│   ├── all_events.json                  # Base event metadata
│   ├── attachment_extractions.json      # Structured extractions
│   └── attachments/
│       ├── 0890_0000038160/             # PDFs organized by event ID
│       │   ├── Bid_Specification.pdf
│       │   └── Addendum_1.pdf
│       └── 3790_0000037817/
│           └── SOW_Document.pdf
```

The v2 pipeline writes per-source manifests to `scrapes/v2/manifests/{source_id}/latest.json` and mirrored PDFs to `scrapes/v2/attachments/{event_id}/`; see [v2/README.md](v2/README.md).

---

## Frontend integration (v1 behavior, no longer in the code)

> As of 2026-12-21 the `/api/events` route does none of the merging described
> below. It reads the v2 manifests under `scrapes/v2/manifests/` and passes
> each event through, trimming oversized `attachment_rollup` entries and
> dropping closed events and duplicate titles. It does not read
> `attachment_extractions.json`, and the regex fallbacks for licenses and
> capabilities are gone. The matcher reads RFPs from Postgres `rfp_cache`,
> which the scraper keeps in sync through `/api/cron/sync-rfp-cache`.

In v1, the frontend `/api/events` route (`front_end/src/app/api/events/route.ts`) merged extraction data with base events:

- **NAICS codes**: Directly from `extraction.naics_codes`
- **Certifications**: From `extraction.certifications_required`, with a text-based regex fallback that detects contractor licenses (Class A/B/C/C-XX), DIR registration, and PE licenses from description and attachment text when the structured extraction missed them
- **Capabilities**: Inferred via regex from title/description (LLM-extracted capabilities are not used as primary source due to quality issues)
- **Other fields**: Clearances, set-asides, deliverables, evaluation criteria, contract duration, and location details are passed through directly

In v1, no frontend code changes were needed when new extractions were uploaded to S3.

---

## After a new scrape (v1 only)

In v2 there is no separate step; enrichment is part of the scrape. For the v1 scripts: after running the webscraper (`cal_eprocure_store.py`), run the extraction to process any new events:

```bash
python webscraping/extract_attachments.py
```

The script will automatically detect which events already have extractions and only process new ones. Results are uploaded to S3. The frontend no longer reads them (see above); its 5-minute S3 cache (`cache.s3TtlMs` in `civitas.config.json`) now applies to the v2 manifests.
