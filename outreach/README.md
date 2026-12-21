# Civitas User Discovery Outreach

Tools for compiling government contractor contacts from PlanetBids and sending cold outreach emails for user discovery interviews.

_Last checked against the code on 2026-12-21._

## Overview

PlanetBids portals publish a **Prospective Bidders** list for each open bid, showing companies that downloaded bid documents. This includes company name, contact name, email, phone, and address — ideal for reaching contractors actively engaged in government procurement.

These scripts touch live portals and real inboxes. The contact lists hold real people's details. Do not run the scrapers or the sender casually, and never commit their output.

## Files

| File | Description |
|------|-------------|
| `scrape_contacts.py` | Scrapes prospective bidder contacts from the 41 PlanetBids portals in `PLANETBIDS_AGENCIES` (`webscraping/v2/scrapers/planetbids.py`), the same list the v2 scraper uses. Mostly Southern California, plus Sacramento, Fresno and Bakersfield. |
| `scrape_bay_area.py` | Scrapes contacts from 5 Bay Area PlanetBids portals (Mountain View, Sunnyvale, Menlo Park, Richmond, Walnut Creek), defined in the script itself |
| `send_emails.py` | Sends personalized plain-text cold emails via SMTP with dry-run, batching, and logging. The subject and body are the `SUBJECT_TEMPLATE` and `BODY_TEMPLATE` strings in this file. |
| `email_template.html` | An earlier draft of the email with `{{contact_name}}` and `{{company}}` placeholders. `send_emails.py` does not read it. |
| `.env.example` | SMTP credential template — copy to `.env` and fill in |
| `contacts.csv` | Output of `scrape_contacts.py` (generated locally; not tracked) |
| `contacts_bay_area.csv` | Output of `scrape_bay_area.py` (generated locally; not tracked) |
| `contacts_all.csv` | Merged contacts, Bay Area first, deduplicated. Merged by hand; no script here produces it (not tracked). |
| `send_log.csv` | Written by `send_emails.py`: one row per attempted send (email, name, company, status, timestamp) |

The contact CSVs hold personal data and are gitignored (`outreach/contacts*.csv`). Regenerate them with the scrape scripts below. `send_log.csv` also holds email addresses and is **not** covered by that pattern, so do not `git add` it.

## Usage

Run everything from the repo root.

### Scraping contacts

```bash
# Scrape the PLANETBIDS_AGENCIES portals (41 agencies), stopping at 200 unique contacts
python outreach/scrape_contacts.py --target 200

# Scrape Bay Area portals (5 agencies)
python outreach/scrape_bay_area.py --target 200

# Limit to first N portals (useful for testing)
python outreach/scrape_contacts.py --portals 3 --target 50

# Write somewhere other than the default outreach/contacts.csv
python outreach/scrape_contacts.py --output outreach/contacts_test.csv
```

| Script | Flags | Default output |
|---|---|---|
| `scrape_contacts.py` | `--portals N`, `--target N` (default 200), `--output PATH` | `outreach/contacts.csv` |
| `scrape_bay_area.py` | `--target N` (default 200), `--output PATH` | `outreach/contacts_bay_area.csv` |

Both run headless Chromium without logging in and wait 1.5 seconds between bid pages.

### Sending emails

```bash
# 1. Set up credentials
cp outreach/.env.example outreach/.env
# Edit .env with your address and password or App Password

# 2. Preview emails without sending
python outreach/send_emails.py --csv outreach/contacts_all.csv --dry-run --limit 5

# 3. Send a small batch first
python outreach/send_emails.py --csv outreach/contacts_all.csv --limit 20 --delay 10

# 4. Send all (with 5s delay between emails)
python outreach/send_emails.py --csv outreach/contacts_all.csv --delay 5

# Resume from a given row of the CSV
python outreach/send_emails.py --csv outreach/contacts_all.csv --start 50
```

| Flag | Default | Meaning |
|---|---|---|
| `--csv PATH` | `outreach/contacts.csv` | Contacts file to read |
| `--dry-run` | off | Print each email instead of sending; needs no credentials |
| `--limit N` | none | Stop after N contacts |
| `--start N` | 0 | Skip the first N rows |
| `--delay SECONDS` | 5 | Pause between sends |

**Known issue (found 2026-12-21, not fixed):** `build_email` formats `SUBJECT_TEMPLATE` with only `contact_name`, but the subject line uses `{company}`. As written, the script raises `KeyError: 'company'` on the first contact, in dry-run mode too. Pass `company=company` to the subject's `.format(...)` call before using it.

### Environment variables

Read from the shell or from `outreach/.env` (shell values win). Names only; see `.env.example`.

| Variable | Required | Notes |
|---|---|---|
| `SMTP_EMAIL` | yes | Sender address and SMTP login |
| `SMTP_PASSWORD` | yes | Account password or App Password |
| `SMTP_HOST` | no | Code default is `smtp.gmail.com`; `.env.example` sets `smtp.office365.com` |
| `SMTP_PORT` | no | Default `587` (STARTTLS) |

For Gmail, use an App Password (https://myaccount.google.com/apppasswords). For Outlook / Office 365, including `@stanford.edu`, use the account password, or an App Password if MFA is on.

### CSV format

The contact CSVs have the following columns:

| Column | Description |
|--------|-------------|
| `company` | Company name |
| `contact_name` | Contact person's name |
| `email` | Email address |
| `phone` | Phone number |
| `address` | Street address |
| `city` | City |
| `state` | State |
| `agency` | Issuing agency (e.g. "City of San Diego") |
| `bid_title` | The RFP/bid they were listed on |
| `bid_number` | Bid/invitation number |

`send_emails.py` uses only `email`, `contact_name` and `company`. It greets the contact by first name.

## Dependencies

- The v2 scraper requirements (`pip install -r webscraping/v2/requirements.txt`, then `playwright install chromium`). `scrape_contacts.py` imports the portal list from `webscraping.v2`, which needs `pydantic`, `boto3` and `python-dotenv` as well as `playwright`.
- `send_emails.py` needs only the Python standard library (`smtplib`, `csv`, `email`).

## Notes

- The sender tracks sent emails in `send_log.csv` and skips any address already in it, to avoid duplicate sends on re-runs. Failed sends are logged too, so an address that failed once is also skipped until its row is removed.
- Bay Area PlanetBids coverage is limited — most Bay Area cities use BidNet, OpenGov, or Biddingo instead
- Contacts are deduplicated by email address across all portals within one run
