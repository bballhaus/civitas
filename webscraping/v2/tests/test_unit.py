"""
Unit tests for the Civitas v2 scraping system.
Tests data models, normalization pipeline, merge logic, and utilities
without any network calls.
"""

import pytest
from datetime import datetime

# Models
from webscraping.v2.models import (
    RawScrapedEvent,
    EnrichedEvent,
    AttachmentExtraction,
    ContactInfo,
    EventStatus,
    SiteConfig,
    ScraperType,
    SourceManifest,
)

# Pipeline
from webscraping.v2.pipeline.normalize import (
    normalize_event,
    infer_industry,
    extract_location,
    extract_estimated_value,
)

# Utils
from webscraping.v2.utils import event_hash, make_event_id

# Runner (merge logic)
from webscraping.v2.orchestrator.runner import merge_events


# ============================================================================
# Utils tests
# ============================================================================

class TestUtils:
    def test_event_hash_deterministic(self):
        h1 = event_hash("caleprocure", "3600/0000037948")
        h2 = event_hash("caleprocure", "3600/0000037948")
        assert h1 == h2
        assert len(h1) == 12

    def test_event_hash_different_inputs(self):
        h1 = event_hash("caleprocure", "3600/0000037948")
        h2 = event_hash("caleprocure", "3600/0000037949")
        assert h1 != h2

    def test_make_event_id(self):
        eid = make_event_id("caleprocure", "3600/0000037948")
        assert eid.startswith("caleprocure-")
        assert len(eid) == len("caleprocure-") + 12

    def test_make_event_id_deterministic(self):
        eid1 = make_event_id("planetbids_san_diego", "BID-2024-001")
        eid2 = make_event_id("planetbids_san_diego", "BID-2024-001")
        assert eid1 == eid2


# ============================================================================
# Model validation tests
# ============================================================================

class TestModels:
    def test_raw_scraped_event_minimal(self):
        event = RawScrapedEvent(
            source_id="test",
            source_event_id="001",
            source_url="https://example.com/event/001",
            title="Test RFP",
        )
        assert event.source_id == "test"
        assert event.description == ""
        assert event.attachment_urls == []
        assert event.contact.name is None

    def test_raw_scraped_event_full(self):
        event = RawScrapedEvent(
            source_id="caleprocure",
            source_event_id="3600/001",
            source_url="https://caleprocure.ca.gov/event/3600/001",
            title="Office Cleaning Services",
            description="Janitorial services for state buildings",
            issuing_agency="Department of General Services",
            posted_date="01/15/2025",
            due_date="02/15/2025",
            contact=ContactInfo(name="Jane Doe", email="jane@ca.gov", phone="555-1234"),
            procurement_type="RFP",
            attachment_urls=["https://example.com/doc.pdf"],
            raw_metadata={"format": "RFP"},
        )
        assert event.contact.email == "jane@ca.gov"
        assert len(event.attachment_urls) == 1

    def test_raw_scraped_event_missing_required(self):
        with pytest.raises(Exception):
            RawScrapedEvent(source_id="test")  # missing required fields

    def test_enriched_event_defaults(self):
        event = EnrichedEvent(
            id="test-abc123def456",
            source_id="test",
            source_event_id="001",
            source_url="https://example.com",
            title="Test",
        )
        assert event.status == EventStatus.OPEN
        assert event.location == "California"
        assert event.estimated_value == "TBD"
        assert event.industry == "Government Services"
        assert event.naics_codes == []
        assert event.capabilities == []

    def test_attachment_extraction(self):
        ext = AttachmentExtraction(
            naics_codes=["561720", "561730"],
            certifications_required=["DBE", "SBE"],
            set_aside_types=["Small Business"],
            capabilities_required=["Janitorial", "Floor Care"],
            contract_value_estimate="$500,000",
            key_requirements_summary="Janitorial services for 5 buildings",
        )
        assert len(ext.naics_codes) == 2
        assert ext.contract_value_estimate == "$500,000"

    def test_site_config_defaults(self):
        config = SiteConfig(
            site_id="test",
            name="Test Site",
            url="https://example.com",
        )
        assert config.enabled is True
        assert config.scraper_type == ScraperType.STRUCTURED
        assert config.health_status.value == "healthy"

    def test_source_manifest(self):
        manifest = SourceManifest(
            source_id="test",
            source_name="Test",
            total_events=0,
        )
        assert manifest.events == []
        assert manifest.updated_at  # auto-generated

    def test_extraction_separates_certs_from_licenses(self):
        ext = AttachmentExtraction(
            certifications_required=["DBE", "DIR Registration"],
            licenses_required=["CSLB Class A General Contractor", "C-10 Electrical"],
        )
        assert "DBE" in ext.certifications_required
        assert "CSLB Class A General Contractor" in ext.licenses_required
        # The two lists do not bleed into each other
        assert "CSLB Class A General Contractor" not in ext.certifications_required
        assert "DBE" not in ext.licenses_required

    def test_enriched_event_has_licenses_field(self):
        e = EnrichedEvent(
            id="x", source_id="s", source_event_id="e",
            source_url="https://x", title="t",
            certifications=["DBE"],
            licenses_required=["CSLB Class A General Contractor"],
        )
        # Round-trip preserves both
        e2 = EnrichedEvent.model_validate_json(e.model_dump_json())
        assert e2.certifications == ["DBE"]
        assert e2.licenses_required == ["CSLB Class A General Contractor"]

    def test_extraction_carries_incumbent_fields(self):
        ext = AttachmentExtraction(
            incumbent_vendor="ABC Cleaning Services Inc.",
            incumbent_contract_end="2026-06-30",
        )
        assert ext.incumbent_vendor == "ABC Cleaning Services Inc."
        assert ext.incumbent_contract_end == "2026-06-30"

    def test_normalize_passes_incumbent_through(self):
        ext = AttachmentExtraction(
            incumbent_vendor="ABC Cleaning Services Inc.",
            incumbent_contract_end="2026-06-30",
        )
        raw = RawScrapedEvent(
            source_id="caleprocure",
            source_event_id="3600/0000037948",
            source_url="https://example.com",
            title="Test",
        )
        enriched = normalize_event(raw, extraction=ext)
        assert enriched.incumbent_vendor == "ABC Cleaning Services Inc."
        assert enriched.incumbent_contract_end == "2026-06-30"

    def test_normalize_incumbent_none_when_no_extraction(self):
        raw = RawScrapedEvent(
            source_id="planetbids_san_diego",
            source_event_id="139554",
            source_url="https://example.com",
            title="Test",
        )
        enriched = normalize_event(raw, extraction=None)
        assert enriched.incumbent_vendor is None
        assert enriched.incumbent_contract_end is None


# ============================================================================
# Normalize pipeline tests
# ============================================================================

class TestNormalize:
    def _make_raw(self, **kwargs) -> RawScrapedEvent:
        defaults = {
            "source_id": "test",
            "source_event_id": "001",
            "source_url": "https://example.com",
            "title": "Test Event",
        }
        defaults.update(kwargs)
        return RawScrapedEvent(**defaults)

    def test_normalize_basic(self):
        raw = self._make_raw(
            title="Office Cleaning Services",
            issuing_agency="Department of General Services",
        )
        enriched = normalize_event(raw)
        assert enriched.id.startswith("test-")
        assert enriched.title == "Office Cleaning Services"
        assert enriched.agency == "Department of General Services"
        assert enriched.status == EventStatus.OPEN

    def test_normalize_with_extraction(self):
        raw = self._make_raw(title="IT Network Upgrade")
        extraction = AttachmentExtraction(
            naics_codes=["541512"],
            capabilities_required=["Network Infrastructure"],
            contract_value_estimate="$1,200,000",
            location_details=["Sacramento, CA"],
        )
        enriched = normalize_event(raw, extraction)
        assert enriched.naics_codes == ["541512"]
        assert enriched.estimated_value == "$1,200,000"
        assert enriched.location == "Sacramento, CA"

    def test_normalize_encoding_fix(self):
        raw = self._make_raw(title="Service \u00bf Maintenance")
        enriched = normalize_event(raw)
        assert "\u00bf" not in enriched.title
        assert "\u2013" in enriched.title


class TestInferIndustry:
    def test_construction(self):
        assert infer_industry("", "Highway Bridge Repair") == "Construction"

    def test_it_services(self):
        assert infer_industry("", "Cloud Migration Software") == "IT Services"

    def test_janitorial(self):
        assert infer_industry("", "Janitorial Cleaning Services") == "Facilities Maintenance"

    def test_environmental(self):
        assert infer_industry("", "Hazardous Waste Remediation") == "Environmental Services"

    def test_dept_fallback(self):
        assert infer_industry("Dept of Transportation", "Misc Services") == "Transportation"

    def test_default(self):
        assert infer_industry("", "General Administrative Work") == "Government Services"

    def test_cyber_not_security(self):
        """Cyber should map to IT, not Security."""
        result = infer_industry("", "Cybersecurity Assessment Services")
        assert result == "IT Services"


# TestInferCapabilities removed 2026-05-26 alongside the infer_capabilities
# regex tagger it covered. Capability tagging now happens in
# front_end/scripts/tag-rfp-naics.ts (LLM-based, NAICS-codes output) and is
# covered by the matching-v2 test suite via the substitutes matrix lookup.


class TestExtractLocation:
    def test_city_ca_pattern(self):
        loc = extract_location("Project in Sacramento, CA 95814", "", "")
        assert "Sacramento" in loc

    def test_county_pattern(self):
        loc = extract_location("Orange County Bridge Replacement", "", "")
        assert "Orange County, CA" == loc

    def test_city_name_match(self):
        loc = extract_location("San Diego Highway Project", "", "")
        assert "San Diego" in loc

    def test_default_california(self):
        loc = extract_location("General Widget Procurement", "", "")
        assert loc == "California"

    def test_city_field_in_description(self):
        loc = extract_location("", "City: Fresno\nCounty: Fresno", "")
        assert "Fresno" in loc


class TestExtractEstimatedValue:
    def test_single_value(self):
        assert extract_estimated_value("Estimated cost $500,000") == "$500,000"

    def test_range(self):
        val = extract_estimated_value("Budget $100,000 - $200,000")
        assert "$100,000" in val

    def test_no_value(self):
        assert extract_estimated_value("No budget specified") == "TBD"


# ============================================================================
# Merge logic tests
# ============================================================================

class TestMergeEvents:
    def _make_enriched(self, eid: str, title: str = "Test") -> EnrichedEvent:
        return EnrichedEvent(
            id=eid,
            source_id="test",
            source_event_id=eid,
            source_url="https://example.com",
            title=title,
            status=EventStatus.OPEN,
            first_seen_at="2025-01-01T00:00:00",
            last_seen_at="2025-01-01T00:00:00",
        )

    def test_all_new_events(self):
        existing = {}
        fresh = [self._make_enriched("a"), self._make_enriched("b")]
        merged = merge_events(existing, fresh)
        assert len(merged) == 2
        assert all(e.status == EventStatus.OPEN for e in merged)

    def test_existing_updated(self):
        existing = {"a": self._make_enriched("a", "Old Title")}
        fresh = [self._make_enriched("a", "New Title")]
        merged = merge_events(existing, fresh)
        assert len(merged) == 1
        event = merged[0]
        assert event.title == "New Title"
        assert event.first_seen_at == "2025-01-01T00:00:00"  # preserved
        assert event.status == EventStatus.OPEN

    def test_missing_marked_closed(self):
        existing = {
            "a": self._make_enriched("a"),
            "b": self._make_enriched("b"),
        }
        fresh = [self._make_enriched("a")]
        merged = merge_events(existing, fresh)
        assert len(merged) == 2
        by_id = {e.id: e for e in merged}
        assert by_id["a"].status == EventStatus.OPEN
        assert by_id["b"].status == EventStatus.CLOSED
        assert by_id["b"].closed_at is not None

    def test_new_and_existing_combined(self):
        existing = {"a": self._make_enriched("a")}
        fresh = [self._make_enriched("a"), self._make_enriched("c")]
        merged = merge_events(existing, fresh)
        assert len(merged) == 2
        ids = {e.id for e in merged}
        assert ids == {"a", "c"}

    def test_empty_both(self):
        merged = merge_events({}, [])
        assert merged == []

    def test_already_closed_stays_closed(self):
        old = self._make_enriched("a")
        old.status = EventStatus.CLOSED
        old.closed_at = "2025-01-02T00:00:00"
        existing = {"a": old}
        fresh = []
        merged = merge_events(existing, fresh)
        assert len(merged) == 1
        assert merged[0].status == EventStatus.CLOSED
        assert merged[0].closed_at == "2025-01-02T00:00:00"  # preserved, not overwritten


# ============================================================================
# Site registry tests
# ============================================================================

class TestSiteRegistry:
    def test_registry_loads(self):
        from webscraping.v2.orchestrator.runner import SITE_REGISTRY
        assert len(SITE_REGISTRY) > 50  # 62 expected
        assert "caleprocure" in SITE_REGISTRY
        assert SITE_REGISTRY["la_ramp"].enabled
        assert "la_city" not in SITE_REGISTRY  # replaced by la_ramp
        assert "sf_city" in SITE_REGISTRY

    def test_planetbids_sites_present(self):
        from webscraping.v2.orchestrator.runner import SITE_REGISTRY
        pb_sites = [k for k in SITE_REGISTRY if k.startswith("planetbids_")]
        assert len(pb_sites) >= 35

    def test_bidsync_sites_present(self):
        from webscraping.v2.orchestrator.runner import SITE_REGISTRY
        bs_sites = [k for k in SITE_REGISTRY if k.startswith("bidsync_")]
        assert len(bs_sites) >= 10

    def test_scraper_factory(self):
        from webscraping.v2.orchestrator.runner import SITE_REGISTRY, get_scraper
        from webscraping.v2.scrapers.caleprocure import CalEprocureScraper
        from webscraping.v2.scrapers.planetbids import PlanetBidsScraper
        from webscraping.v2.scrapers.bidsync import BidSyncScraper

        scraper = get_scraper(SITE_REGISTRY["caleprocure"])
        assert isinstance(scraper, CalEprocureScraper)

        scraper = get_scraper(SITE_REGISTRY["planetbids_san_diego"])
        assert isinstance(scraper, PlanetBidsScraper)

        scraper = get_scraper(SITE_REGISTRY["bidsync_all_ca"])
        assert isinstance(scraper, BidSyncScraper)


# ============================================================================
# BidSync agency matching tests
# ============================================================================

class TestBidSyncAgencyMatching:
    def test_exact_match(self):
        from webscraping.v2.scrapers.bidsync import _match_agency
        site_id, name = _match_agency("City of Long Beach")
        assert site_id == "bidsync_long_beach"

    def test_substring_match(self):
        from webscraping.v2.scrapers.bidsync import _match_agency
        site_id, name = _match_agency("County of Orange - Purchasing")
        assert site_id == "bidsync_orange_county"

    def test_unknown_agency(self):
        from webscraping.v2.scrapers.bidsync import _match_agency
        site_id, name = _match_agency("City of Unknown Town")
        assert site_id.startswith("bidsync_")
        assert "unknown" in site_id.lower()


# ============================================================================
# Market intel: parser helpers
# ============================================================================

class TestPlanetBidsParsers:
    def test_parse_currency(self):
        from webscraping.v2.scrapers.planetbids_parsers import parse_currency
        assert parse_currency("$1,190,650.00") == 119065000
        assert parse_currency("$0.00") == 0
        assert parse_currency("$2.50") == 250
        assert parse_currency("Total: $42,000") == 4200000  # no cents
        assert parse_currency("") is None
        assert parse_currency(None) is None
        assert parse_currency("N/A") is None

    def test_parse_responsive(self):
        from webscraping.v2.scrapers.planetbids_parsers import parse_responsive
        assert parse_responsive("Yes") is True
        assert parse_responsive("yes") is True
        assert parse_responsive("No") is False
        assert parse_responsive("NO") is False
        assert parse_responsive("Non-Responsive") is False
        assert parse_responsive("") is None
        assert parse_responsive(None) is None
        assert parse_responsive("maybe") is None

    def test_parse_certifications(self):
        from webscraping.v2.scrapers.planetbids_parsers import parse_certifications
        assert parse_certifications("MBE, WBE, DBE, CADIR") == ["MBE", "WBE", "DBE", "CADIR"]
        assert parse_certifications("Local") == ["Local"]
        assert parse_certifications("") == []
        assert parse_certifications(None) == []
        # Drops absurdly long tokens (probably not certs)
        assert "verylongtokenherethatsnotacert" not in parse_certifications(
            "MBE, verylongtokenherethatsnotacert, DBE"
        )

    def test_parse_vendor_block_full(self):
        from webscraping.v2.scrapers.planetbids_parsers import parse_vendor_block
        v = parse_vendor_block(
            "Select Electric, Inc.\n"
            "1700 E. Via Burton\n"
            "Anaheim, California 92806\n"
            "Contact: Landon Smith\n"
            "Phone: 619-460-6060"
        )
        assert v.name == "Select Electric, Inc."
        assert v.address == "1700 E. Via Burton"
        assert v.city == "Anaheim"
        assert v.state == "California"
        assert v.zip_code == "92806"
        assert v.contact_name == "Landon Smith"
        assert v.phone == "619-460-6060"
        # Certifications come from a separate cell, not the vendor block
        assert v.certifications == []

    def test_parse_vendor_block_skips_fax_keeps_email(self):
        from webscraping.v2.scrapers.planetbids_parsers import parse_vendor_block
        v = parse_vendor_block(
            "AGC San Diego\n"
            "10140 Riverford Rd. Plan Room\n"
            "Lakeside, California 92040\n"
            "Contact: Scherrise Judge\n"
            "Phone: 858-558-7444\n"
            "Fax: 858-558-8444\n"
            "p******m@agcsd.org"
        )
        assert v.name == "AGC San Diego"
        assert v.phone == "858-558-7444"  # not Fax
        assert v.email_redacted == "p******m@agcsd.org"
        assert v.zip_code == "92040"

    def test_parse_vendor_block_empty(self):
        from webscraping.v2.scrapers.planetbids_parsers import parse_vendor_block
        assert parse_vendor_block("") is None
        assert parse_vendor_block(None) is None
        assert parse_vendor_block("   \n  ") is None


# ============================================================================
# Market intel: model round-trip
# ============================================================================

class TestMarketIntelModels:
    def test_vendor_round_trip(self):
        from webscraping.v2.models import Vendor
        v = Vendor(
            name="Select Electric, Inc.",
            city="Anaheim",
            state="California",
            zip_code="92806",
            certifications=["MBE", "CADIR"],
        )
        json_str = v.model_dump_json()
        v2 = Vendor.model_validate_json(json_str)
        assert v2.name == v.name
        assert v2.certifications == v.certifications

    def test_bid_result_round_trip(self):
        from webscraping.v2.models import Vendor, BidResult
        br = BidResult(
            vendor=Vendor(name="HMS Construction"),
            amount_cents=127500000,
            amount_display="$1,275,000.00",
            responsive=True,
        )
        br2 = BidResult.model_validate_json(br.model_dump_json())
        assert br2.amount_cents == 127500000
        assert br2.responsive is True
        assert br2.vendor.name == "HMS Construction"

    def test_enriched_event_with_market_intel(self):
        from webscraping.v2.models import (
            EnrichedEvent, Vendor, ProspectiveBidder, BidResult, Award,
        )
        v = Vendor(name="Acme Corp")
        e = EnrichedEvent(
            id="x",
            source_id="planetbids_san_diego",
            source_event_id="139554",
            source_url="https://example.com",
            title="Test",
            prospective_bidders=[ProspectiveBidder(vendor=v, classification="Bidder")],
            bid_results=[BidResult(vendor=v, amount_cents=100000)],
            award=Award(vendor=v, amount_cents=100000),
        )
        # Round-trip through JSON preserves nested structure
        e2 = EnrichedEvent.model_validate_json(e.model_dump_json())
        assert len(e2.prospective_bidders) == 1
        assert e2.prospective_bidders[0].vendor.name == "Acme Corp"
        assert e2.bid_results[0].amount_cents == 100000
        assert e2.award.amount_cents == 100000


# ============================================================================
# Merge: historical market-intel preservation
# ============================================================================

class TestMergePreservesMarketIntel:
    def _enriched_with_intel(
        self, eid: str, has_intel: bool = False
    ) -> EnrichedEvent:
        from webscraping.v2.models import Vendor, BidResult, Award
        e = EnrichedEvent(
            id=eid,
            source_id="planetbids_san_diego",
            source_event_id=eid,
            source_url="https://example.com",
            title="Test",
            status=EventStatus.OPEN,
        )
        if has_intel:
            v = Vendor(name="Past Bidder")
            e.bid_results = [BidResult(vendor=v, amount_cents=42_000_00)]
            e.award = Award(vendor=v, amount_cents=42_000_00)
        return e

    def test_existing_intel_preserved_when_fresh_lacks_it(self):
        """A re-scrape that doesn't capture bid_results/award should not
        clobber data captured by a previous --include-awarded run."""
        existing = {"a": self._enriched_with_intel("a", has_intel=True)}
        fresh = [self._enriched_with_intel("a", has_intel=False)]
        merged = merge_events(existing, fresh)
        assert len(merged) == 1
        assert len(merged[0].bid_results) == 1
        assert merged[0].bid_results[0].amount_cents == 4_200_000
        assert merged[0].award is not None

    def test_fresh_intel_overrides_existing(self):
        from webscraping.v2.models import Vendor, BidResult
        existing = {"a": self._enriched_with_intel("a", has_intel=True)}
        fresh_event = self._enriched_with_intel("a", has_intel=False)
        fresh_event.bid_results = [
            BidResult(vendor=Vendor(name="New Bidder"), amount_cents=500_000_00)
        ]
        merged = merge_events(existing, [fresh_event])
        assert merged[0].bid_results[0].vendor.name == "New Bidder"
        assert merged[0].bid_results[0].amount_cents == 50_000_000


# ============================================================================
# PlanetBids pagination
# ============================================================================

class TestPlanetBidsPagination:
    def test_default_no_pagination(self):
        from webscraping.v2.scrapers.planetbids import PlanetBidsScraper, get_planetbids_site_configs
        cfg = get_planetbids_site_configs()["planetbids_san_diego"]
        s = PlanetBidsScraper(cfg)
        assert s.batch_offset == 0
        assert s.batch_size is None
        assert s.total_available == 0

    def test_paginated_init(self):
        from webscraping.v2.scrapers.planetbids import PlanetBidsScraper, get_planetbids_site_configs
        cfg = get_planetbids_site_configs()["planetbids_san_diego"]
        s = PlanetBidsScraper(cfg, batch_offset=8, batch_size=8)
        assert s.batch_offset == 8
        assert s.batch_size == 8

    def test_run_site_batch_routes_planetbids(self):
        # Verifies the orchestrator factory branches PlanetBids through pagination
        # without actually running a scrape. Uses inspect to confirm the constructor
        # is called with batch params.
        import inspect
        from webscraping.v2.orchestrator import runner
        src = inspect.getsource(runner.run_site_batch)
        assert "planetbids_" in src
        assert "PlanetBidsScraper" in src
        assert "batch_offset=batch_offset" in src
        assert "batch_size=batch_size" in src


# ============================================================================
# OpenGov API client tests (no network — fake requests via monkeypatch)
# ============================================================================

class TestOpenGovApiClient:
    def _scraper(self, **kwargs):
        from webscraping.v2.scrapers.opengov import OpenGovScraper
        cfg = SiteConfig(
            site_id="opengov_pasadena",
            name="City of Pasadena",
            url="https://procurement.opengov.com/portal/pasadena",
            scraper_type=ScraperType.STRUCTURED,
            config={
                "slug": "pasadena",
                "name": "City of Pasadena",
                "url": "https://procurement.opengov.com/portal/pasadena",
            },
        )
        return OpenGovScraper(cfg, **kwargs)

    def _stub_listing(self, scraper, total, open_count=None):
        """Serve `total` rows, open ones first, from a fake paginated endpoint."""
        open_count = total if open_count is None else open_count
        calls = []

        class Resp:
            def __init__(self, data):
                self._data = data

            def json(self):
                return self._data

        def fake_request(method, url, json=None, **_):
            calls.append(json)
            start = (json["page"] - 1) * json["limit"]
            ids = range(total)[start:start + json["limit"]]
            return Resp({"count": total, "rows": [
                {"id": i, "status": "open" if i < open_count else "closed"} for i in ids
            ]})

        scraper._request_with_retry = fake_request
        return calls

    def test_full_scrape_lists_every_page(self):
        # Regression: batch_size=None fell back to 12, so a "full" run saw only
        # the first page and the runner then closed every other listing.
        s = self._scraper()
        calls = self._stub_listing(s, total=119)
        assert [r["id"] for r in s._list_projects()] == list(range(119))
        assert [c["page"] for c in calls] == [1, 2, 3]

    def test_full_scrape_stops_after_open_rows(self):
        s = self._scraper()
        calls = self._stub_listing(s, total=1424, open_count=60)
        assert len(s._list_projects()) == 60
        assert [c["page"] for c in calls] == [1, 2, 3]

    def test_batched_scrape_lists_one_page(self):
        s = self._scraper(batch_offset=12, batch_size=12)
        calls = self._stub_listing(s, total=119)
        assert [r["id"] for r in s._list_projects()] == list(range(12, 24))
        assert len(calls) == 1

    def test_extract_procurement_type(self):
        from webscraping.v2.scrapers.opengov import _extract_procurement_type
        assert _extract_procurement_type("2026-RFP-0123") == "RFP"
        assert _extract_procurement_type("RFB-2026-007") == "RFB"
        assert _extract_procurement_type("2026-IFB-CIV-0216") == "IFB"
        assert _extract_procurement_type("RFQ-001") == "RFQ"
        # Unknown shape falls back to RFP.
        assert _extract_procurement_type("some-random-id") == "RFP"
        assert _extract_procurement_type("") == "RFP"

    def test_extract_contact_prefers_display_name(self):
        from webscraping.v2.scrapers.opengov import _extract_contact
        c = _extract_contact({
            "contactDisplayName": "Jane Doe",
            "contactFirstName": "Janet",
            "contactLastName": "Smith",
            "contactEmail": "jane@example.gov",
            "contactPhoneComplete": "(626) 555-0100 ext 42",
            "contactPhone": "626-555-0100",
        })
        assert c.name == "Jane Doe"
        assert c.email == "jane@example.gov"
        assert c.phone == "(626) 555-0100 ext 42"

    def test_extract_contact_falls_back_to_first_last(self):
        from webscraping.v2.scrapers.opengov import _extract_contact
        c = _extract_contact({
            "contactFirstName": "Janet",
            "contactLastName": "Smith",
            "contactEmail": "",
            "contactPhone": "626-555-0100",
        })
        assert c.name == "Janet Smith"
        assert c.email is None
        assert c.phone == "626-555-0100"

    def test_extract_contact_all_blank(self):
        from webscraping.v2.scrapers.opengov import _extract_contact
        c = _extract_contact({})
        assert c.name is None
        assert c.email is None
        assert c.phone is None

    def test_strip_html_handles_tags_and_entities(self):
        from webscraping.v2.scrapers.opengov import _strip_html
        html = "<p>Hello&nbsp;<b>world</b> &amp; goodbye</p>"
        assert _strip_html(html) == "Hello world & goodbye"
        assert _strip_html("") == ""

    def test_build_event_from_detail(self):
        s = self._scraper()
        detail = {
            "id": 232604,
            "title": "Design-Build Services for a Hydrogen Fueling Station",
            "financialId": "2026-RFP-0123",
            "summary": "<p>Full RFP description.</p>",
            "status": "open",
            "releaseProjectDate": "2026-04-08T22:25:33.381Z",
            "proposalDeadline": "2026-06-08T21:00:54.486Z",
            "government": {
                "code": "pasadena",
                "organization": {"name": "City of Pasadena", "id": 530},
            },
            "department": {"id": 5, "name": "Public Works"},
            "contactDisplayName": "Jane Doe",
            "contactEmail": "jane@cityofpasadena.net",
            "contactPhone": "626-555-0100",
        }
        ev = s._build_event(detail, listing_row={"id": 232604})
        assert ev is not None
        assert ev.source_event_id == "2026-RFP-0123"
        assert ev.source_url == "https://procurement.opengov.com/portal/pasadena/projects/232604"
        assert ev.title == detail["title"]
        assert ev.description == "Full RFP description."
        assert ev.issuing_agency == "City of Pasadena"
        assert ev.posted_date == detail["releaseProjectDate"]
        assert ev.due_date == detail["proposalDeadline"]
        assert ev.procurement_type == "RFP"
        assert ev.contact.email == "jane@cityofpasadena.net"
        assert ev.raw_metadata["project_id"] == 232604
        assert ev.raw_metadata["financial_id"] == "2026-RFP-0123"
        assert ev.raw_metadata["department"] == "Public Works"

    def test_build_event_falls_back_to_project_id_when_no_financial_id(self):
        s = self._scraper()
        ev = s._build_event(
            {"id": 999, "title": "Something", "summary": ""},
            listing_row={"id": 999},
        )
        assert ev is not None
        assert ev.source_event_id == "999"
        assert ev.source_url.endswith("/projects/999")

    def test_list_projects_uses_page_when_offset_is_clean_multiple(self, monkeypatch):
        from webscraping.v2.scrapers import opengov as og

        captured = {}

        class FakeResp:
            status_code = 200
            ok = True

            def raise_for_status(self):
                pass

            def json(self):
                return {
                    "count": 100,
                    "rows": [{"id": i, "status": "open"} for i in range(12)],
                }

        def fake_post(url, json=None, timeout=None, headers=None):
            captured["url"] = url
            captured["body"] = json
            return FakeResp()

        monkeypatch.setattr(og.requests, "post", fake_post)

        s = self._scraper(batch_offset=24, batch_size=12)
        rows = s._list_projects()
        assert len(rows) == 12
        assert s.total_available == 100
        assert captured["body"] == {"status": "open", "page": 3, "limit": 12}
        assert captured["url"].endswith("/government/pasadena/project/public")

    def test_list_projects_slices_locally_when_offset_is_not_a_multiple(
        self, monkeypatch
    ):
        from webscraping.v2.scrapers import opengov as og

        captured = {}

        class FakeResp:
            status_code = 200
            ok = True

            def raise_for_status(self):
                pass

            def json(self):
                # 15 rows requested, return 15 — all status=open so the
                # detail-404 filter is a no-op for this test.
                return {
                    "count": 50,
                    "rows": [{"id": i, "status": "open"} for i in range(15)],
                }

        def fake_post(url, json=None, timeout=None, headers=None):
            captured["body"] = json
            return FakeResp()

        monkeypatch.setattr(og.requests, "post", fake_post)

        s = self._scraper(batch_offset=5, batch_size=10)
        rows = s._list_projects()
        # Should request page=1, limit=15, then slice [5:15]
        assert captured["body"]["page"] == 1
        assert captured["body"]["limit"] == 15
        assert [r["id"] for r in rows] == list(range(5, 15))

    def test_list_projects_drops_review_status_rows(self, monkeypatch):
        """OpenGov listing returns review-status projects that 404 on
        detail. The scraper filters them out at list time so we don't
        blast 404s downstream."""
        from webscraping.v2.scrapers import opengov as og

        class FakeResp:
            status_code = 200
            ok = True

            def raise_for_status(self):
                pass

            def json(self):
                return {
                    "count": 100,
                    "rows": [
                        {"id": 1, "status": "open"},
                        {"id": 2, "status": "review"},  # would 404 on detail
                        {"id": 3, "status": "open"},
                        {"id": 4, "status": "closed"},
                        {"id": 5, "status": "OPEN"},  # case-insensitive match
                    ],
                }

        monkeypatch.setattr(
            og.requests, "post", lambda *a, **k: FakeResp()
        )
        s = self._scraper(batch_offset=0, batch_size=5)
        rows = s._list_projects()
        assert [r["id"] for r in rows] == [1, 3, 5]
        assert s.total_available == 100  # count not affected by filter


# ============================================================================
# OpenGov discovery probe tests (no network)
# ============================================================================

class TestOpenGovDiscoveryProbe:
    def _candidate(self, slug="long-beach"):
        from webscraping.v2.agents.discovery import Candidate
        return Candidate(
            platform="opengov",
            site_id=f"opengov_{slug.replace('-', '_')}",
            slug=slug,
            name=f"City of {slug.title()}",
            url=f"https://procurement.opengov.com/portal/{slug}",
        )

    def test_api_probe_verifies_when_count_positive(self, monkeypatch):
        from webscraping.v2.agents import discovery as disc

        class FakeResp:
            status_code = 200
            ok = True

            def json(self):
                return {"count": 7, "rows": [{}]}

        monkeypatch.setattr(disc.requests, "post", lambda *a, **kw: FakeResp())

        c = self._candidate()
        disc._probe_one_api_listing(c, disc.PLATFORM_PROFILES["opengov"])
        assert c.verified is True
        assert c.listing_count_observed == 7
        assert "count=7" in c.verification_notes

    def test_api_probe_rejects_when_count_zero(self, monkeypatch):
        from webscraping.v2.agents import discovery as disc

        class FakeResp:
            status_code = 200
            ok = True

            def json(self):
                return {"count": 0, "rows": []}

        monkeypatch.setattr(disc.requests, "post", lambda *a, **kw: FakeResp())

        c = self._candidate()
        disc._probe_one_api_listing(c, disc.PLATFORM_PROFILES["opengov"])
        assert c.verified is False
        assert "count=0" in c.verification_notes

    def test_api_probe_rejects_on_404(self, monkeypatch):
        from webscraping.v2.agents import discovery as disc

        class FakeResp:
            status_code = 404
            ok = False

            def json(self):
                return {}

        monkeypatch.setattr(disc.requests, "post", lambda *a, **kw: FakeResp())

        c = self._candidate(slug="not-a-real-slug")
        disc._probe_one_api_listing(c, disc.PLATFORM_PROFILES["opengov"])
        assert c.verified is False
        assert "404" in c.verification_notes


# ============================================================================
# Site investigation agent — pure-helper tests (no browser, no Anthropic API)
# ============================================================================

class TestInvestigationSpec:
    def test_valid_spec_roundtrips(self):
        from webscraping.v2.agents.site_investigation import (
            InvestigationSpec, ListingEndpoint, DetailEndpoint,
        )
        s = InvestigationSpec(
            portal_url="https://procurement.opengov.com/portal/pasadena",
            platform_class="opengov_api",
            confidence="high",
            listing=ListingEndpoint(
                method="POST",
                url_template="https://api.procurement.opengov.com/api/v1/government/{slug}/project/public",
                body_template='{"status":"open","page":1,"limit":50}',
                headers_required={"User-Agent": "Mozilla/5.0 ..."},
                response_format="json",
                rows_path="rows",
                row_id_field="id",
                row_title_field="title",
            ),
            detail=DetailEndpoint(
                method="GET",
                url_template="https://api.procurement.opengov.com/api/v1/project/{id}",
                response_format="json",
                summary_field="summary",
                attachment_array_path="attachments",
                attachment_url_field="url",
                attachment_filename_field="filename",
                contact_email_field="contactEmail",
            ),
            notes="API 403s default python-requests UA",
        )
        d = s.model_dump()
        assert d["platform_class"] == "opengov_api"
        assert d["listing"]["row_id_field"] == "id"
        assert d["detail"]["attachment_url_field"] == "url"

    def test_missing_required_listing_field_raises(self):
        from pydantic import ValidationError
        from webscraping.v2.agents.site_investigation import InvestigationSpec
        with pytest.raises(ValidationError):
            InvestigationSpec(
                portal_url="x",
                platform_class="opengov_api",
                confidence="high",
                # listing missing
            )


class TestToolSchemaIntegrity:
    def test_handler_names_match_schema_names(self):
        from webscraping.v2.agents.site_investigation import (
            TOOL_HANDLERS, TOOL_SCHEMAS,
        )
        schema_names = {s["name"] for s in TOOL_SCHEMAS}
        handler_names = set(TOOL_HANDLERS.keys())
        assert schema_names == handler_names, (
            f"diff: {schema_names ^ handler_names}"
        )

    def test_every_schema_is_well_formed(self):
        from webscraping.v2.agents.site_investigation import TOOL_SCHEMAS
        for s in TOOL_SCHEMAS:
            assert "name" in s
            assert "description" in s and len(s["description"]) > 20
            assert "input_schema" in s
            assert s["input_schema"]["type"] == "object"


class TestTerminalTools:
    def test_report_accepts_valid_spec(self):
        import asyncio
        from webscraping.v2.agents.site_investigation import (
            Toolbox, tool_report,
        )
        tb = Toolbox(page=None, capture=None)  # type: ignore[arg-type]
        spec_args = {
            "portal_url": "https://x",
            "platform_class": "opengov_api",
            "confidence": "high",
            "listing": {
                "method": "GET",
                "url_template": "https://x/api",
                "response_format": "json",
            },
        }
        result = asyncio.run(tool_report(tb, spec_args))
        assert "spec accepted" in result
        assert tb.spec_received is not None
        assert tb.spec_received.platform_class == "opengov_api"

    def test_report_rejects_invalid_spec(self):
        import asyncio
        from webscraping.v2.agents.site_investigation import (
            Toolbox, tool_report,
        )
        tb = Toolbox(page=None, capture=None)  # type: ignore[arg-type]
        result = asyncio.run(tool_report(tb, {"portal_url": "x"}))
        assert result.startswith("ERROR")
        assert tb.spec_received is None

    def test_give_up_records_reason(self):
        import asyncio
        from webscraping.v2.agents.site_investigation import (
            Toolbox, tool_give_up,
        )
        tb = Toolbox(page=None, capture=None)  # type: ignore[arg-type]
        asyncio.run(tool_give_up(tb, {"reason": "site requires login"}))
        assert tb.failure_reason == "site requires login"


class TestNetworkCaptureFilter:
    def test_filtered_drops_noise_hosts(self):
        from webscraping.v2.agents.site_investigation import (
            CapturedRequest, NetworkCapture,
        )

        # Bypass the constructor (it wires page event handlers); we only
        # exercise the filter logic.
        capture = NetworkCapture.__new__(NetworkCapture)
        capture.requests = [
            CapturedRequest(method="GET", url="https://api.procurement.opengov.com/api/v1/project/1", post_data=None, resource_type="xhr", timestamp=0),
            CapturedRequest(method="POST", url="https://api.segment.io/v1/p", post_data="x", resource_type="fetch", timestamp=0),
            CapturedRequest(method="POST", url="https://events.launchdarkly.com/events", post_data="x", resource_type="xhr", timestamp=0),
            CapturedRequest(method="GET", url="https://faro-collector-prod-us-central-0.grafana.net/collect", post_data=None, resource_type="fetch", timestamp=0),
        ]
        out = capture.filtered()
        assert len(out) == 1
        assert "opengov.com" in out[0].url

    def test_filtered_with_host_filter(self):
        from webscraping.v2.agents.site_investigation import (
            CapturedRequest, NetworkCapture,
        )
        capture = NetworkCapture.__new__(NetworkCapture)
        capture.requests = [
            CapturedRequest(method="GET", url="https://api.procurement.opengov.com/api/v1/x", post_data=None, resource_type="xhr", timestamp=0),
            CapturedRequest(method="GET", url="https://www.rampla.org/s/sfsites/aura", post_data=None, resource_type="xhr", timestamp=0),
        ]
        og = capture.filtered("opengov")
        assert len(og) == 1
        assert "opengov" in og[0].url


class TestSpecDrivenHelpers:
    """Pure-function helpers — exercise without network."""

    def test_fill_template_substitutes_known_placeholders(self):
        from webscraping.v2.scrapers.spec_driven import fill_template
        out = fill_template(
            "https://api.example.com/{slug}/projects?page={page}&limit={limit}",
            slug="long-beach", page=2, limit=25,
        )
        assert out == "https://api.example.com/long-beach/projects?page=2&limit=25"

    def test_fill_template_preserves_unknown_placeholders(self):
        # `{id}` is a per-row substitution that happens at detail time;
        # the listing-time call should leave it intact.
        from webscraping.v2.scrapers.spec_driven import fill_template
        out = fill_template(
            "https://api.example.com/project/{id}",
            slug="x", page=1, limit=10,
        )
        assert out == "https://api.example.com/project/{id}"

    def test_fill_template_works_inside_json_body(self):
        # The reason fill_template uses regex instead of str.format —
        # JSON braces would otherwise collide with `.format()` syntax.
        from webscraping.v2.scrapers.spec_driven import fill_template
        out = fill_template(
            '{"status":"open","page":{page},"limit":{limit}}',
            page=3, limit=10,
        )
        import json as _json
        parsed = _json.loads(out)
        assert parsed == {"status": "open", "page": 3, "limit": 10}

    def test_traverse_root_returns_data_unchanged(self):
        from webscraping.v2.scrapers.spec_driven import traverse
        data = {"rows": [1, 2, 3]}
        assert traverse(data, "") is data

    def test_traverse_dotted_path_descends(self):
        from webscraping.v2.scrapers.spec_driven import traverse
        data = {"data": {"projects": [{"id": 1}]}}
        assert traverse(data, "data.projects") == [{"id": 1}]

    def test_traverse_missing_key_returns_none(self):
        from webscraping.v2.scrapers.spec_driven import traverse
        assert traverse({"a": 1}, "missing.path") is None

    def test_strip_html_collapses_whitespace(self):
        from webscraping.v2.scrapers.spec_driven import strip_html
        html = "<p>Hello   <b>world</b>.</p>\n<p>Second  para.</p>"
        assert strip_html(html) == "Hello world. Second para."


class TestSpecDrivenScraper:
    """Spec → SiteConfig → scraper, with HTTP mocked."""

    def _opengov_like_spec(self) -> dict:
        # The worked example baked into the agent's system prompt — same
        # shape the agent emits for OpenGov-class portals.
        return {
            "portal_url": "https://procurement.opengov.com/portal/{slug}",
            "platform_class": "opengov_api",
            "confidence": "high",
            "listing": {
                "method": "POST",
                "url_template": "https://api.example.com/api/v1/government/{slug}/project/public",
                "body_template": '{"status":"open","page":{page},"limit":{limit}}',
                "headers_required": {},
                "response_format": "json",
                "rows_path": "rows",
                "row_id_field": "id",
                "row_title_field": "title",
            },
            "detail": {
                "method": "GET",
                "url_template": "https://api.example.com/api/v1/project/{id}",
                "headers_required": {},
                "response_format": "json",
                "summary_field": "summary",
                "attachment_array_path": "attachments",
                "attachment_url_field": "url",
                "attachment_filename_field": "filename",
                "contact_email_field": "contactEmail",
                "contact_name_field": "contactDisplayName",
                "contact_phone_field": "contactPhone",
            },
            "notes": "API 403s default UA; needs browser UA",
        }

    def _make_scraper(self):
        from webscraping.v2.models import ScraperType, SiteConfig
        from webscraping.v2.scrapers.spec_driven import SpecDrivenScraper
        config = SiteConfig(
            site_id="spec_opengov_api_long_beach",
            name="City of Long Beach",
            url="https://procurement.opengov.com/portal/long-beach",
            scraper_type=ScraperType.SPEC_DRIVEN,
            config={
                "slug": "long-beach",
                "name": "City of Long Beach",
                "url": "https://procurement.opengov.com/portal/long-beach",
                "spec": self._opengov_like_spec(),
            },
        )
        return SpecDrivenScraper(config, batch_offset=0, batch_size=5)

    def test_init_requires_spec_in_config(self):
        from webscraping.v2.models import ScraperType, SiteConfig
        from webscraping.v2.scrapers.spec_driven import SpecDrivenScraper
        with pytest.raises(ValueError, match="requires site_config.config"):
            SpecDrivenScraper(SiteConfig(
                site_id="x", name="x", url="x",
                scraper_type=ScraperType.SPEC_DRIVEN,
                config={},
            ))

    def test_build_event_from_row_and_detail(self):
        scraper = self._make_scraper()
        row = {"id": 42, "title": "RFP for traffic study", "financialId": "2026-RFP-0123"}
        detail = {
            "id": 42,
            "title": "RFP for traffic study",
            "summary": "<p>Find a vendor to do <b>traffic study</b>.</p>",
            "contactEmail": "buyer@longbeach.gov",
            "contactDisplayName": "Jane Doe",
            "contactPhone": "555-1212",
            "attachments": [
                {"url": "https://s3.example/rfp.pdf", "filename": "rfp.pdf"},
            ],
        }
        event = scraper._build_event(row, "42", "RFP for traffic study", detail)
        assert event.source_event_id == "42"
        assert event.title == "RFP for traffic study"
        assert event.issuing_agency == "City of Long Beach"
        assert event.description == "Find a vendor to do traffic study."
        assert event.contact.email == "buyer@longbeach.gov"
        assert event.contact.name == "Jane Doe"
        assert event.contact.phone == "555-1212"
        assert event.source_url == (
            "https://procurement.opengov.com/portal/long-beach/projects/42"
        )
        assert event.raw_metadata["spec_platform_class"] == "opengov_api"
        assert event.raw_metadata["spec_confidence"] == "high"

    def test_html_response_format_delegates_to_html_scraper(self):
        """HTML specs no longer raise — they delegate to HtmlSpecScraper."""
        from webscraping.v2.models import ScraperType, SiteConfig
        from webscraping.v2.scrapers.spec_driven import SpecDrivenScraper
        from webscraping.v2.scrapers.spec_html import HtmlSpecScraper
        spec = self._opengov_like_spec()
        spec["listing"]["response_format"] = "html"
        spec["detail"] = None
        config = SiteConfig(
            site_id="spec_html_demo",
            name="X",
            url="https://x",
            scraper_type=ScraperType.SPEC_DRIVEN,
            config={"slug": "x", "name": "X", "url": "https://x", "spec": spec},
        )
        # HtmlSpecScraper accepts the same SiteConfig shape — sanity-check
        # that init succeeds (the actual scrape runs Playwright, which
        # we don't exercise in unit tests).
        html_scraper = HtmlSpecScraper(config, batch_size=5)
        assert html_scraper.spec.listing.response_format == "html"
        assert html_scraper.spec.platform_class == "opengov_api"

        # And SpecDrivenScraper accepts the spec without raising.
        sd_scraper = SpecDrivenScraper(config, batch_size=5)
        assert sd_scraper.spec.listing.response_format == "html"

    def test_listing_total_picked_up_from_count_field(self):
        """Common shape: {count, rows[]} — make sure batching has a total."""
        import unittest.mock as mock
        scraper = self._make_scraper()
        fake_response = mock.Mock()
        fake_response.json.return_value = {
            "count": 257,
            "rows": [{"id": i, "title": f"Bid {i}"} for i in range(5)],
        }
        fake_response.raise_for_status = lambda: None
        with mock.patch("webscraping.v2.scrapers.spec_driven.requests.post",
                        return_value=fake_response) as post:
            rows = scraper._fetch_listing()
        assert len(rows) == 5
        assert scraper.total_available == 257
        call_args = post.call_args
        assert call_args.args[0] == (
            "https://api.example.com/api/v1/government/long-beach/project/public"
        )
        assert call_args.kwargs["json"] == {"status": "open", "page": 1, "limit": 5}

    def test_listing_fallback_total_when_no_count(self):
        """Some platforms don't expose a total — fall back to len(rows)."""
        import unittest.mock as mock
        scraper = self._make_scraper()
        fake_response = mock.Mock()
        fake_response.json.return_value = {
            "rows": [{"id": 1, "title": "A"}, {"id": 2, "title": "B"}],
        }
        fake_response.raise_for_status = lambda: None
        with mock.patch("webscraping.v2.scrapers.spec_driven.requests.post",
                        return_value=fake_response):
            rows = scraper._fetch_listing()
        assert len(rows) == 2
        assert scraper.total_available == 2


class TestSpecDrivenRegistry:
    def test_site_id_format_combines_platform_and_slug(self):
        from webscraping.v2.agents.spec_onboarding import _site_id_for
        assert _site_id_for("long-beach", "opengov_api") == "spec_opengov_api_long_beach"
        assert _site_id_for("Long Beach!", "Salesforce Aura") == (
            "spec_salesforce_aura_long_beach"
        )


class TestBudgetMeter:
    """Cost extraction + cap math. S3 backing is mocked."""

    def test_usage_cost_for_known_model(self):
        from webscraping.v2.budget import usage_cost_usd
        usage = {"input_tokens": 1_000_000, "output_tokens": 100_000}
        # Sonnet: $3 input / $15 output per million
        assert usage_cost_usd(usage, "claude-sonnet-4-6") == pytest.approx(4.5)

    def test_usage_cost_includes_prompt_cache_tokens(self):
        # Cache reads are billed at ~1/10th of input rate; cache writes
        # at ~1.25× input. Both must be recorded.
        from webscraping.v2.budget import usage_cost_usd
        usage = {
            "input_tokens": 1000,
            "output_tokens": 500,
            "cache_creation_input_tokens": 4000,
            "cache_read_input_tokens": 50000,
        }
        cost = usage_cost_usd(usage, "claude-sonnet-4-6")
        # 1k input × $3/M + 500 out × $15/M + 4k write × $3.75/M
        # + 50k read × $0.30/M = 0.003 + 0.0075 + 0.015 + 0.015 = 0.0405
        assert cost == pytest.approx(0.0405, abs=1e-4)

    def test_usage_cost_unknown_model_returns_zero(self):
        from webscraping.v2.budget import usage_cost_usd
        cost = usage_cost_usd(
            {"input_tokens": 999_999}, "claude-doesnt-exist"
        )
        assert cost == 0.0

    def test_daily_cap_uses_ramp_then_steady(self):
        import os
        from datetime import date
        from webscraping.v2.budget import (
            daily_cap_usd, HIGH_CAP_USD, STEADY_CAP_USD,
            PIPELINE_START_DATE, RAMP_END_DATE,
        )
        old = os.environ.pop("DAILY_BUDGET_USD", None)
        try:
            assert daily_cap_usd(PIPELINE_START_DATE) == HIGH_CAP_USD
            assert daily_cap_usd(RAMP_END_DATE) == STEADY_CAP_USD
            assert daily_cap_usd(date(2027, 1, 1)) == STEADY_CAP_USD
        finally:
            if old is not None:
                os.environ["DAILY_BUDGET_USD"] = old

    def test_daily_cap_env_override_wins(self):
        import os
        from webscraping.v2.budget import daily_cap_usd
        old = os.environ.get("DAILY_BUDGET_USD")
        os.environ["DAILY_BUDGET_USD"] = "12.50"
        try:
            assert daily_cap_usd() == 12.50
        finally:
            if old is None:
                os.environ.pop("DAILY_BUDGET_USD", None)
            else:
                os.environ["DAILY_BUDGET_USD"] = old

    def test_ensure_budget_raises_when_over_cap(self):
        import unittest.mock as mock
        from webscraping.v2 import budget
        with mock.patch.object(budget, "_load_meter",
                               return_value={"spent_usd": 24.50,
                                             "cap_usd": 25.0,
                                             "by_source": {}}):
            with pytest.raises(budget.BudgetExceeded):
                budget.ensure_budget(1.00, source="exploration")

    def test_ensure_budget_passes_when_under_cap(self):
        import unittest.mock as mock
        from webscraping.v2 import budget
        with mock.patch.object(budget, "_load_meter",
                               return_value={"spent_usd": 1.00,
                                             "cap_usd": 5.0,
                                             "by_source": {}}):
            budget.ensure_budget(1.00, source="exploration")  # no raise


class TestIssueLog:
    def test_summarise_issues_buckets_by_category_and_severity(self):
        from webscraping.v2.issues import summarise_issues
        items = [
            {"category": "investigation_failed", "severity": "warn"},
            {"category": "investigation_failed", "severity": "error"},
            {"category": "budget_exceeded", "severity": "warn"},
        ]
        out = summarise_issues(items)
        assert out["total"] == 3
        assert out["by_category"]["investigation_failed"] == 2
        assert out["by_severity"]["warn"] == 2
        assert out["by_severity"]["error"] == 1


class TestExplorationHelpers:
    def test_classify_url_recognises_opengov(self):
        from webscraping.v2.agents.exploration import classify_url
        assert classify_url(
            "https://procurement.opengov.com/portal/long-beach"
        ) == "opengov"

    def test_classify_url_recognises_planetbids(self):
        from webscraping.v2.agents.exploration import classify_url
        assert classify_url(
            "https://vendors.planetbids.com/portal/12345/bo/bo-search"
        ) == "planetbids"

    def test_classify_url_recognises_salesforce_aura(self):
        from webscraping.v2.agents.exploration import classify_url
        assert classify_url(
            "https://example.force.com/s/sfsites/aura"
        ) == "salesforce_aura"

    def test_classify_url_unknown_for_random_gov_url(self):
        from webscraping.v2.agents.exploration import classify_url
        assert classify_url(
            "https://cityofalbany.org/procurement/bids"
        ) == "unknown"

    def test_report_candidate_dedupes_within_run(self):
        from webscraping.v2.agents.exploration import (
            ExplorerToolbox, tool_report_candidate,
        )
        tb = ExplorerToolbox(category="ca_cities")
        url = "https://procurement.opengov.com/portal/long-beach"
        r1 = tool_report_candidate(tb, {
            "url": url, "agency_name": "City of Long Beach",
            "platform_guess": "opengov", "reasoning": "url pattern",
        })
        assert "accepted" in r1
        r2 = tool_report_candidate(tb, {
            "url": url, "agency_name": "City of Long Beach",
            "platform_guess": "opengov", "reasoning": "duplicate",
        })
        assert "duplicate" in r2.lower()
        assert len(tb.candidates) == 1

    def test_report_candidate_skips_already_onboarded(self):
        from webscraping.v2.agents.exploration import (
            ExplorerToolbox, tool_report_candidate,
        )
        url = "https://procurement.opengov.com/portal/pasadena"
        tb = ExplorerToolbox(category="ca_cities", skip_urls={url})
        result = tool_report_candidate(tb, {
            "url": url, "agency_name": "City of Pasadena",
            "platform_guess": "opengov", "reasoning": "...",
        })
        assert "already onboarded" in result.lower()
        assert tb.candidates == []

    def test_report_candidate_pattern_overrides_agent_guess(self):
        # Agent says 'unknown' but URL matches a known pattern → trust
        # the pattern. Defends against the agent mis-classifying.
        from webscraping.v2.agents.exploration import (
            ExplorerToolbox, tool_report_candidate,
        )
        tb = ExplorerToolbox(category="ca_cities")
        tool_report_candidate(tb, {
            "url": "https://procurement.opengov.com/portal/x",
            "agency_name": "X", "platform_guess": "unknown",
            "reasoning": "agent didn't recognise",
        })
        assert tb.candidates[0].platform_guess == "opengov"


class TestSmartRouter:
    def test_extract_opengov_slug(self):
        from webscraping.v2.agents.spec_onboarding import _extract_opengov_slug
        assert _extract_opengov_slug(
            "https://procurement.opengov.com/portal/long-beach"
        ) == "long-beach"
        assert _extract_opengov_slug(
            "https://procurement.opengov.com/portal/santa-monica/projects"
        ) == "santa-monica"
        assert _extract_opengov_slug(
            "https://example.com/bids"
        ) is None

    def test_extract_planetbids_portal_id(self):
        from webscraping.v2.agents.spec_onboarding import (
            _extract_planetbids_portal_id,
        )
        assert _extract_planetbids_portal_id(
            "https://vendors.planetbids.com/portal/17950/bo/bo-search"
        ) == "17950"
        assert _extract_planetbids_portal_id(
            "https://vendors.planetbids.com/portal/39475"
        ) == "39475"
        assert _extract_planetbids_portal_id("https://example.com") is None

    def test_bidsync_route_marks_covered_no_scrape(self):
        # BidSync candidates short-circuit without burning budget: the
        # bidsync_all_ca aggregate scraper already covers them.
        from webscraping.v2.agents.spec_onboarding import _route_known_bidsync
        result = _route_known_bidsync(
            url="https://contracting.example.bidsync.com",
            agency_name="City of Example",
        )
        assert result is not None
        assert result.accepted is True
        assert result.spec_class == "bidsync_covered"
        assert result.events_scraped == 0
        assert "bidsync_all_ca" in result.reason


class TestPlanetBidsDynamicRegistry:
    def test_get_planetbids_site_configs_merges_s3_then_code_wins(self):
        import unittest.mock as mock
        from webscraping.v2.scrapers import planetbids as pb

        s3_entries = {
            "planetbids_test_city": {
                "portal_id": "99999",
                "name": "City of Test",
                "url": "https://vendors.planetbids.com/portal/99999",
            },
        }
        with mock.patch.object(
            pb, "_load_planetbids_from_s3", return_value=s3_entries
        ):
            configs = pb.get_planetbids_site_configs()

        # S3-onboarded entry shows up
        assert "planetbids_test_city" in configs
        assert configs["planetbids_test_city"].config["portal_id"] == "99999"
        # In-code entries are still present
        assert any(sid.startswith("planetbids_") and sid != "planetbids_test_city"
                   for sid in configs)


class TestHtmlSpecScraperHelpers:
    """Pure helpers in spec_html — exercise without Playwright."""

    def test_collapse_whitespace(self):
        from webscraping.v2.scrapers.spec_html import _collapse
        assert _collapse("  hello\n\n  world  ") == "hello world"
        assert _collapse("") == ""

    def test_absolutize_full_url_unchanged(self):
        from webscraping.v2.scrapers.spec_html import _absolutize
        assert _absolutize(
            "https://other.example/x", "https://base.example/y"
        ) == "https://other.example/x"

    def test_absolutize_relative_path(self):
        from webscraping.v2.scrapers.spec_html import _absolutize
        assert _absolutize(
            "/bid/123", "https://example.gov/procurement/list"
        ) == "https://example.gov/bid/123"

    def test_absolutize_protocol_relative(self):
        from webscraping.v2.scrapers.spec_html import _absolutize
        assert _absolutize(
            "//cdn.example.com/file.pdf", "https://example.gov/x"
        ) == "https://cdn.example.com/file.pdf"

    def test_html_scraper_requires_spec_in_config(self):
        from webscraping.v2.models import ScraperType, SiteConfig
        from webscraping.v2.scrapers.spec_html import HtmlSpecScraper
        with pytest.raises(ValueError, match="requires site_config.config"):
            HtmlSpecScraper(SiteConfig(
                site_id="x", name="x", url="x",
                scraper_type=ScraperType.SPEC_DRIVEN,
                config={},
            ))


class TestExplorationPauseTurn:
    """Make sure the agent loop continues when Anthropic returns
    stop_reason=pause_turn from a web_search call."""

    def test_loop_continues_on_pause_turn_then_completes(self):
        """Simulate: turn 1 = web_search → pause_turn (no client tools);
        turn 2 = report_candidate + mark_category_complete."""
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.agents import exploration

        # Fake Anthropic responses
        class FakeBlock:
            def __init__(self, **kw):
                for k, v in kw.items():
                    setattr(self, k, v)
            def model_dump(self, **_): return self.__dict__

        class FakeUsage:
            input_tokens = 100; output_tokens = 50
            cache_creation_input_tokens = 0; cache_read_input_tokens = 0

        # Turn 1: server tool only, stop_reason=pause_turn
        r1 = mock.Mock()
        r1.content = [
            FakeBlock(type="server_tool_use", name="web_search",
                      input={"query": "CA judicial procurement"}),
            FakeBlock(type="web_search_tool_result", tool_use_id="srv_1",
                      content=[]),
        ]
        r1.stop_reason = "pause_turn"
        r1.usage = FakeUsage()

        # Turn 2: one report_candidate + one mark_category_complete (terminal)
        report_call = FakeBlock(
            type="tool_use", id="tu_1", name="report_candidate",
            input={"url": "https://courts.example.gov/bids",
                   "agency_name": "Example Court",
                   "platform_guess": "custom",
                   "reasoning": "agency site"},
        )
        complete_call = FakeBlock(
            type="tool_use", id="tu_2", name="mark_category_complete",
            input={"note": "ok"},
        )
        r2 = mock.Mock()
        r2.content = [report_call, complete_call]
        r2.stop_reason = "tool_use"
        r2.usage = FakeUsage()

        fake_client = mock.Mock()
        fake_client.messages.create.side_effect = [r1, r2]

        with mock.patch.object(exploration, "anthropic") as anth_mock, \
             mock.patch.object(exploration, "ANTHROPIC_API_KEY", "fake-key"), \
             mock.patch.object(exploration, "_known_skip_set", return_value=set()), \
             mock.patch.object(exploration, "_existing_urls_for_category",
                               return_value=set()), \
             mock.patch.object(exploration, "save_candidates",
                               return_value="s3://fake"), \
             mock.patch.object(exploration.budget, "ensure_budget"), \
             mock.patch.object(exploration.budget, "record_response"), \
             mock.patch.object(exploration.budget, "record_web_search"):
            anth_mock.Anthropic.return_value = fake_client
            candidates = asyncio.run(
                exploration.run_exploration("judicial", max_turns=5)
            )

        # Loop ran twice (didn't bail on pause_turn), candidate captured.
        # That's the load-bearing proof: before the fix the loop exited
        # after call_count==1 with 0 candidates.
        assert fake_client.messages.create.call_count == 2
        assert len(candidates) == 1
        assert candidates[0].agency_name == "Example Court"


    def test_loop_exits_on_end_turn_with_no_tool_use(self):
        """Sanity: non-pause_turn stops still exit cleanly (no infinite loop)."""
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.agents import exploration

        class FakeUsage:
            input_tokens = 50; output_tokens = 10
            cache_creation_input_tokens = 0; cache_read_input_tokens = 0

        # stop_reason=end_turn with only a text block — no tools at all.
        # Loop should break, not continue.
        text_only = mock.Mock()
        text_only.content = [type("B", (), {"type": "text", "text": "done",
                                              "model_dump": lambda self, **_: {}})()]
        text_only.stop_reason = "end_turn"
        text_only.usage = FakeUsage()

        fake_client = mock.Mock()
        fake_client.messages.create.return_value = text_only

        with mock.patch.object(exploration, "anthropic") as anth_mock, \
             mock.patch.object(exploration, "ANTHROPIC_API_KEY", "fake-key"), \
             mock.patch.object(exploration, "_known_skip_set", return_value=set()), \
             mock.patch.object(exploration, "_existing_urls_for_category",
                               return_value=set()), \
             mock.patch.object(exploration.budget, "ensure_budget"), \
             mock.patch.object(exploration.budget, "record_response"), \
             mock.patch.object(exploration.budget, "record_web_search"):
            anth_mock.Anthropic.return_value = fake_client
            candidates = asyncio.run(
                exploration.run_exploration("judicial", max_turns=5)
            )

        # Should exit after 1 call, no infinite loop, no candidates.
        assert fake_client.messages.create.call_count == 1
        assert candidates == []


class TestLambdaInvestigateAndOnboardRouting:
    """The handler should smart-route by platform_guess and only invoke
    the (expensive) investigation agent for unknown / custom URLs."""

    def test_handler_classifies_opengov_when_platform_not_provided(self):
        """Auto-classification fills `platform_guess` from the URL when
        the caller omits it — confirms the cheap path is selected."""
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler

        # Prior asyncio.run() calls in this file close the default loop.
        # The Lambda handler uses asyncio.get_event_loop().run_until_complete()
        # which then RuntimeErrors on Python 3.13+ without a current loop.
        # Establish a fresh one for this test (Lambda's runtime maintains
        # its own loop, so production isn't affected).
        asyncio.set_event_loop(asyncio.new_event_loop())

        captured = {}

        async def fake_smart_route(**kwargs):
            captured.update(kwargs)
            from webscraping.v2.agents.spec_onboarding import SpecOnboardingResult
            return SpecOnboardingResult(
                site_id="opengov_pasadena",
                accepted=True,
                spec_class="opengov_api",
                confidence="high",
                events_scraped=5,
                pdfs_observed=2,
                reason="",
            )

        # Patch the import target so the inline `from ... import` in the
        # handler resolves to our fake.
        import webscraping.v2.agents.spec_onboarding as so_mod
        with mock.patch.object(so_mod, "smart_route_and_onboard",
                               side_effect=fake_smart_route):
            event = {
                "url": "https://procurement.opengov.com/portal/pasadena",
                "name": "City of Pasadena",
                # platform_guess intentionally omitted
            }
            resp = lambda_handler._handle_investigate_and_onboard(event)

        import json as _json
        body = _json.loads(resp["body"])
        assert resp["statusCode"] == 200
        assert body["platform_guess"] == "opengov"
        assert body["accepted"] is True
        assert body["spec_class"] == "opengov_api"
        # The handler invoked the SMART router (not bare investigate_and_onboard)
        assert captured["platform_guess"] == "opengov"
        assert captured["agency_name"] == "City of Pasadena"

    def test_handler_rejects_missing_url_or_name(self):
        from webscraping.v2.deploy import lambda_handler
        resp = lambda_handler._handle_investigate_and_onboard(
            {"url": "https://x"}
        )
        assert resp["statusCode"] == 400


class TestDispatchQueue:
    """Wave-based dispatch — keeps each Lambda invocation under the 900s
    timeout, even for queues larger than a single wave."""

    def _make_context(self):
        class _Ctx:
            function_name = "civitas-rfp-scraper"
        return _Ctx()

    def test_dispatch_queue_fires_first_wave_and_chains_remainder(self):
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler

        fired = []

        def fake_invoke(context, payload):
            fired.append(payload)

        queue = [
            {"site_id": f"planetbids_site_{i}", "batch_offset": 0, "batch_size": 5}
            for i in range(25)
        ]

        with mock.patch.object(lambda_handler, "_invoke_async", side_effect=fake_invoke):
            resp = lambda_handler._handle_dispatch_queue(
                {
                    "mode": "dispatch_queue",
                    "queue": queue,
                    "wave_size": 10,
                    "portal_stagger": 60,
                },
                self._make_context(),
            )

        assert resp["statusCode"] == 200

        portal_fires = [p for p in fired if "site_id" in p]
        chain_fires = [p for p in fired if p.get("mode") == "dispatch_queue"]

        assert len(portal_fires) == 10, "First wave should fire wave_size portals"
        # In-wave staggers: 0, 60, 120, ..., 540
        assert [p["delay_before_start"] for p in portal_fires] == [
            i * 60 for i in range(10)
        ]
        # Every individual portal sleep is < Lambda timeout - margin
        assert all(p["delay_before_start"] < 850 for p in portal_fires)
        # Chain hands off the remaining 15 portals with one wave's delay
        assert len(chain_fires) == 1
        assert len(chain_fires[0]["queue"]) == 15
        assert chain_fires[0]["delay_before_start"] == 600

    def test_dispatch_queue_does_not_chain_when_queue_drained(self):
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler

        fired = []
        with mock.patch.object(
            lambda_handler, "_invoke_async", side_effect=lambda c, p: fired.append(p)
        ):
            lambda_handler._handle_dispatch_queue(
                {"queue": [{"site_id": "a"}, {"site_id": "b"}],
                 "wave_size": 10, "portal_stagger": 30},
                self._make_context(),
            )
        assert [p for p in fired if p.get("mode") == "dispatch_queue"] == []
        assert sum(1 for p in fired if "site_id" in p) == 2

    def test_dispatch_queue_refuses_unsafe_wave_config(self):
        """Caller bug: a wave whose internal sleep exceeds the Lambda
        timeout would have the same failure mode as the bug this rewrite
        fixes. Refuse rather than silently break the chain."""
        from webscraping.v2.deploy import lambda_handler
        resp = lambda_handler._handle_dispatch_queue(
            {"queue": [{"site_id": "a"}], "wave_size": 20, "portal_stagger": 60},
            self._make_context(),
        )
        assert resp["statusCode"] == 500

    def test_run_all_hands_off_to_dispatch_queue(self):
        """mode=all should fire exactly one dispatch_queue invocation
        whose queue contains every enabled site — no upfront cumulative
        delays on the portal payloads themselves."""
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler

        fired = []
        with mock.patch.object(
            lambda_handler, "_invoke_async", side_effect=lambda c, p: fired.append(p)
        ):
            resp = lambda_handler._handle_run_all(
                {"mode": "all", "skip_enrich": True}, self._make_context()
            )

        assert resp["statusCode"] == 200
        assert len(fired) == 1
        seed = fired[0]
        assert seed["mode"] == "dispatch_queue"
        assert len(seed["queue"]) >= 1
        # No entry in the seed queue carries a pre-baked delay — that's the
        # job of the dispatch_queue handler, per-wave.
        for entry in seed["queue"]:
            assert "delay_before_start" not in entry

    def test_run_all_sends_sam_gov_through_batches(self):
        """SAM.gov timed out as one full scrape, so mode=all must queue it as
        a batched single-site entry, never inside a multi-site batch."""
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler
        from webscraping.v2.models import SiteConfig, ScraperType

        registry = {
            "sam_gov_ca": SiteConfig(
                site_id="sam_gov_ca", name="SAM.gov", url="https://sam.gov",
                scraper_type=ScraperType.STRUCTURED,
            ),
            "la_ramp": SiteConfig(
                site_id="la_ramp", name="LA RAMP", url="https://example.gov",
                scraper_type=ScraperType.STRUCTURED,
            ),
        }
        fired = []
        with mock.patch.dict(
            "webscraping.v2.orchestrator.runner.SITE_REGISTRY", registry, clear=True
        ), mock.patch.object(
            lambda_handler, "_invoke_async", side_effect=lambda c, p: fired.append(p)
        ):
            lambda_handler._handle_run_all(
                {"mode": "all", "skip_enrich": False}, self._make_context()
            )

        queue = fired[0]["queue"]
        sam = [e for e in queue if e.get("site_id") == "sam_gov_ca"]
        assert len(sam) == 1
        assert sam[0]["batch_offset"] == 0
        assert sam[0]["batch_size"] == 25
        for entry in queue:
            listed = entry.get("sites", []) + entry.get("remaining_sites", [])
            assert "sam_gov_ca" not in listed
        assert any("la_ramp" in e.get("sites", []) for e in queue)

    def test_run_all_keeps_sam_gov_award_runs_as_full_scrapes(self):
        """Batches can't close archived notices, so an award run must keep
        SAM.gov on the multi-site full scrape."""
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler
        from webscraping.v2.models import SiteConfig, ScraperType

        registry = {
            "sam_gov_ca": SiteConfig(
                site_id="sam_gov_ca", name="SAM.gov", url="https://sam.gov",
                scraper_type=ScraperType.STRUCTURED,
            ),
        }
        fired = []
        with mock.patch.dict(
            "webscraping.v2.orchestrator.runner.SITE_REGISTRY", registry, clear=True
        ), mock.patch.object(
            lambda_handler, "_invoke_async", side_effect=lambda c, p: fired.append(p)
        ):
            lambda_handler._handle_run_all(
                {"mode": "all", "include_awarded": True}, self._make_context()
            )

        queue = fired[0]["queue"]
        assert not any(e.get("site_id") == "sam_gov_ca" for e in queue)
        multi = [e for e in queue if "sam_gov_ca" in e.get("sites", [])]
        assert len(multi) == 1 and multi[0]["include_awarded"] is True


class TestReenrichSkip:
    """The runner short-circuits Haiku calls for events whose attachment
    URL set is unchanged AND whose prior extraction looks healthy.
    These tests pin the guards so a future refactor can't quietly re-introduce
    the per-scrape Haiku spend."""

    def _raw(self, **kwargs) -> RawScrapedEvent:
        defaults = {
            "source_id": "caleprocure",
            "source_event_id": "abc-123",
            "source_url": "https://example.gov/rfp/abc-123",
            "title": "Title",
            "description": "Desc",
            "issuing_agency": "Agency",
            "procurement_type": "RFP",
            "scraped_at": "2026-05-26T00:00:00",
            "attachment_urls": ["https://example.gov/p.pdf"],
        }
        defaults.update(kwargs)
        return RawScrapedEvent(**defaults)

    def _prior(self, healthy: bool, urls: list[str]) -> EnrichedEvent:
        rollup = (
            {"summary": "Janitorial services contract for state buildings.", "text": "...", "pdfsProcessed": ["p.pdf"]}
            if healthy
            else {"summary": "Unknown", "text": "", "pdfsProcessed": []}
        )
        return EnrichedEvent(
            id=make_event_id("caleprocure", "abc-123"),
            source_id="caleprocure",
            source_event_id="abc-123",
            source_url="https://example.gov/rfp/abc-123",
            title="Title",
            description="Desc",
            naics_codes=(["561720"] if healthy else []),
            deliverables=(["weekly janitorial"] if healthy else []),
            attachment_urls=urls,
            attachment_rollup=rollup,
        )

    def test_carry_forward_when_healthy_and_urls_match(self):
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        raw = self._raw()
        prior = self._prior(healthy=True, urls=["https://example.gov/p.pdf"])

        class FakeS3:
            pass

        called = {"enrich": 0}
        with mock.patch.object(
            runner, "load_existing_manifest", return_value={prior.id: prior}
        ), mock.patch.object(
            runner, "enrich_event", side_effect=lambda e: (called.__setitem__("enrich", called["enrich"] + 1), None)[1]
        ):
            out = runner._enrich_or_carry_forward([raw], "caleprocure", FakeS3())

        assert called["enrich"] == 0, "Should NOT have called Haiku when prior is healthy and URLs match"
        assert raw.source_event_id in out
        assert out[raw.source_event_id]["naics_codes"] == ["561720"]
        assert out[raw.source_event_id]["key_requirements_summary"].startswith("Janitorial")

    def test_reenrich_when_urls_change(self):
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        raw = self._raw(attachment_urls=["https://example.gov/p.pdf", "https://example.gov/addendum.pdf"])
        prior = self._prior(healthy=True, urls=["https://example.gov/p.pdf"])

        fake_extraction = AttachmentExtraction(
            naics_codes=["561720"],
            key_requirements_summary="Updated summary after addendum.",
        )

        with mock.patch.object(
            runner, "load_existing_manifest", return_value={prior.id: prior}
        ), mock.patch.object(
            runner, "enrich_event", return_value=fake_extraction
        ) as enrich_mock:
            out = runner._enrich_or_carry_forward([raw], "caleprocure", object())

        assert enrich_mock.call_count == 1, "Adding/replacing PDFs must force re-enrichment"
        assert out[raw.source_event_id]["key_requirements_summary"].startswith("Updated")

    def test_reenrich_when_prior_is_unhealthy(self):
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        raw = self._raw()
        prior = self._prior(healthy=False, urls=["https://example.gov/p.pdf"])
        fake_extraction = AttachmentExtraction(
            naics_codes=["561720"],
            key_requirements_summary="Real summary on retry.",
        )

        with mock.patch.object(
            runner, "load_existing_manifest", return_value={prior.id: prior}
        ), mock.patch.object(
            runner, "enrich_event", return_value=fake_extraction
        ) as enrich_mock:
            out = runner._enrich_or_carry_forward([raw], "caleprocure", object())

        assert enrich_mock.call_count == 1, "Stale 'Unknown' extractions must be retried"
        assert out[raw.source_event_id]["key_requirements_summary"] == "Real summary on retry."

    def test_brand_new_event_calls_enrich(self):
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        raw = self._raw()
        fake_extraction = AttachmentExtraction(
            naics_codes=["236220"],
            key_requirements_summary="Construction contract.",
        )

        with mock.patch.object(
            runner, "load_existing_manifest", return_value={}  # empty manifest
        ), mock.patch.object(
            runner, "enrich_event", return_value=fake_extraction
        ) as enrich_mock:
            out = runner._enrich_or_carry_forward([raw], "caleprocure", object())

        assert enrich_mock.call_count == 1
        assert out[raw.source_event_id]["naics_codes"] == ["236220"]

    def test_event_without_attachments_is_ignored(self):
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        raw = self._raw(attachment_urls=[])
        with mock.patch.object(
            runner, "load_existing_manifest", return_value={}
        ), mock.patch.object(
            runner, "enrich_event"
        ) as enrich_mock:
            out = runner._enrich_or_carry_forward([raw], "caleprocure", object())

        assert enrich_mock.call_count == 0
        assert out == {}


class TestScraperOverhaulRegressions:
    """Regression tests for the webscraping/v2 overhaul fixes."""

    def test_pdfs_processed_stores_filenames_not_full_text(self):
        import unittest.mock as mock
        from webscraping.v2.pipeline import enrich

        long_text = "Detailed RFP scope of work. " * 200
        raw = RawScrapedEvent(
            source_id="caleprocure",
            source_event_id="ev-bloat-1",
            source_url="https://caleprocure.ca.gov/ev-bloat-1",
            title="Janitorial Services",
            description="Short desc",
            issuing_agency="DGS",
            attachment_urls=["https://caleprocure.ca.gov/Scope_Of_Work.pdf"],
            raw_metadata={"attachment_texts": {"Scope_Of_Work.pdf": long_text}},
        )
        fake_llm = {
            "naics_codes": ["561720"],
            "key_requirements_summary": "Janitorial services required.",
        }
        with mock.patch.object(enrich, "call_llm", return_value=fake_llm), \
             mock.patch.object(enrich, "_resolve_llm_provider", return_value="anthropic"):
            ext = enrich.enrich_event(raw)

        assert ext is not None
        assert ext.pdfs_processed == ["Scope_Of_Work.pdf"]
        assert all(len(p) < 200 for p in ext.pdfs_processed)

    def test_description_only_enrichment_for_pdfless_events(self):
        import unittest.mock as mock
        from webscraping.v2.pipeline import enrich

        rich_desc = (
            "The City of San Diego invites proposals from licensed Class A general "
            "engineering contractors for water main replacement, trenching, paving, "
            "and traffic control across downtown corridors. Estimated budget $1.5 million."
        )
        raw = RawScrapedEvent(
            source_id="planetbids_san_diego",
            source_event_id="PB-999",
            source_url="https://pbsystem.planetbids.com/portal/17950/bo/bo-detail/999",
            title="Water Main Replacement",
            description=rich_desc,
            issuing_agency="City of San Diego",
            attachment_urls=[],
            raw_metadata={"categories": ["237110 - Water and Sewer Line Construction"]},
        )
        fake_llm = {
            "naics_codes": ["237110"],
            "licenses_required": ["CSLB Class A"],
            "key_requirements_summary": "Water main replacement requiring Class A license.",
        }
        with mock.patch.object(enrich, "call_llm", return_value=fake_llm) as llm_mock:
            ext = enrich.enrich_event(raw)

        assert llm_mock.call_count == 1
        assert ext is not None
        assert ext.naics_codes == ["237110"]
        assert ext.licenses_required == ["CSLB Class A"]
        assert ext.pdfs_processed == []
        assert ext.total_pdfs_available == 0

    def test_short_description_without_pdfs_skips_enrichment(self):
        from webscraping.v2.pipeline import enrich

        raw = RawScrapedEvent(
            source_id="bidsync_all_ca",
            source_event_id="BS-1",
            source_url="https://bidsync.example/1",
            title="Road Repair",
            description="Too short",
            issuing_agency="City of Fresno",
            attachment_urls=[],
        )
        assert enrich.build_description_enrichment_text(raw) is None
        assert enrich.enrich_event(raw) is None

    def test_resolve_llm_provider_falls_back_to_available_key(self):
        import unittest.mock as mock
        from webscraping.v2.pipeline import enrich

        with mock.patch.object(enrich, "LLM_PROVIDER", "anthropic"), \
             mock.patch.object(enrich, "ANTHROPIC_API_KEY", ""), \
             mock.patch.object(enrich, "OPENAI_API_KEY", "sk-test"), \
             mock.patch.object(enrich, "GROQ_API_KEY", ""):
            assert enrich._resolve_llm_provider() == "openai"

        with mock.patch.object(enrich, "LLM_PROVIDER", "anthropic"), \
             mock.patch.object(enrich, "ANTHROPIC_API_KEY", ""), \
             mock.patch.object(enrich, "OPENAI_API_KEY", ""), \
             mock.patch.object(enrich, "GROQ_API_KEY", "gsk-test"):
            assert enrich._resolve_llm_provider() == "groq"

    def test_download_pdf_enforces_size_limit(self):
        import unittest.mock as mock
        from webscraping.v2.pipeline import enrich

        class _FakeResp:
            def raise_for_status(self):
                pass

            def iter_content(self, chunk_size=65536):
                yield b"x" * 600
                yield b"y" * 600

        with mock.patch.object(enrich, "_is_safe_url", return_value=True), \
             mock.patch.object(enrich, "MAX_PDF_BYTES", 1000), \
             mock.patch("requests.get", return_value=_FakeResp()):
            with pytest.raises(RuntimeError, match="exceeds size limit"):
                enrich.download_pdf("https://example.gov/huge.pdf")

    def test_mirror_pdf_skips_s3_when_env_flag_set(self, monkeypatch):
        import unittest.mock as mock
        from webscraping.v2.pipeline import attachments_mirror

        monkeypatch.setenv("CIVITAS_SKIP_S3_MIRROR", "1")
        with mock.patch.object(attachments_mirror, "get_s3_client") as s3_mock:
            res = attachments_mirror.mirror_pdf("ev-1", "spec.pdf", b"%PDF-1.4 content")
        assert res is None
        assert s3_mock.call_count == 0

    def test_sanitize_event_rollup_strips_bloated_entries(self):
        from webscraping.v2.orchestrator.runner import sanitize_event_rollup

        ev = EnrichedEvent(
            id="caleprocure-1",
            source_id="caleprocure",
            source_event_id="1",
            source_url="https://example.gov/1",
            title="Test",
            attachment_rollup={
                "pdfsProcessed": [
                    "Valid_Spec.pdf",
                    "HUGE RAW TEXT\n" + ("A" * 5000),
                    "Another_Doc.pdf",
                ],
                "totalPdfsAvailable": 2,
            },
        )
        cleaned = sanitize_event_rollup(ev)
        assert cleaned.attachment_rollup["pdfsProcessed"] == [
            "Valid_Spec.pdf",
            "Another_Doc.pdf",
        ]

    def test_merge_events_preserves_mirrored_attachments(self):
        from webscraping.v2.orchestrator.runner import merge_events

        prior = EnrichedEvent(
            id="opengov_pasadena-1",
            source_id="opengov_pasadena",
            source_event_id="1",
            source_url="https://example.gov/1",
            title="Old",
            mirrored_attachments=[
                {"filename": "rfp.pdf", "s3_key": "scrapes/v2/attachments/opengov_pasadena-1/rfp.pdf"}
            ],
        )
        fresh = EnrichedEvent(
            id="opengov_pasadena-1",
            source_id="opengov_pasadena",
            source_event_id="1",
            source_url="https://example.gov/1",
            title="Updated",
            mirrored_attachments=[],
        )
        merged = merge_events({"opengov_pasadena-1": prior}, [fresh])
        assert len(merged) == 1
        assert len(merged[0].mirrored_attachments) == 1
        assert merged[0].mirrored_attachments[0].filename == "rfp.pdf"

    def test_street_names_are_not_locations(self):
        def location(details, agency="City of San Diego"):
            raw = RawScrapedEvent(
                source_id="x", source_event_id="1", source_url="https://example.test",
                title="Sidewalk repair", issuing_agency=agency,
            )
            return normalize_event(raw, AttachmentExtraction(location_details=details)).location

        streets = "Jefferson Street and Rubicon Street"
        assert location([streets]) == "San Diego, CA"
        assert location([streets, "Chula Vista, CA"]) == "Chula Vista, CA"
        assert location(["1200 Orange Avenue"]) == "San Diego, CA"
        assert location([streets], agency="Department of General Services") == "California"

    def test_extract_location_agency_and_expanded_cities(self):
        assert extract_location("HVAC Upgrade", "Replace rooftop units", "City of Palo Alto") == "Palo Alto, CA"
        assert extract_location("Bridge Rehab", "Structural work", "County of Orange") == "Orange County, CA"
        assert extract_location("Solar Microgrid", "Install panels in Sunnyvale facilities", "Cal eProcure") == "Sunnyvale, CA"
        assert extract_location("Streetlights", "LED retrofit in Pasadena", "Municipal") == "Pasadena, CA"

    def test_extract_estimated_value_handles_millions_and_skips_fees(self):
        assert extract_estimated_value("Plan set fee is $25. Estimated project cost is $1.5 million.") == "$1.5 million"
        assert extract_estimated_value("Budget range: $250,000 - $500,000") == "$250,000 - $500,000"
        assert extract_estimated_value("Estimated budget is $1\u20132 million.") == "$1\u20132 million"
        assert extract_estimated_value("Range $1 - $2M for Phase 1.") == "$1 - $2M"
        assert extract_estimated_value("Plan fees $50\u2013$1K. Estimated budget $2.5M.") == "$2.5M"
        assert extract_estimated_value("Cost is $2,500 \u2013 , including labor.") == "$2,500"
        assert extract_estimated_value("Non-refundable deposit of $50 required.") == "TBD"

    def test_opengov_retry_recovers_from_transient_503(self):
        import unittest.mock as mock
        from webscraping.v2.scrapers.opengov import OpenGovScraper, _strip_html

        cfg = SiteConfig(
            site_id="opengov_pasadena",
            name="City of Pasadena",
            url="https://procurement.opengov.com/portal/pasadena",
            scraper_type=ScraperType.STRUCTURED,
            config={"slug": "pasadena"},
        )
        scraper = OpenGovScraper(cfg)

        class _Resp:
            def __init__(self, status_code, payload=None):
                self.status_code = status_code
                self._payload = payload or {}

            def raise_for_status(self):
                if self.status_code >= 400:
                    raise RuntimeError(f"HTTP {self.status_code}")

            def json(self):
                return self._payload

        responses = [_Resp(503), _Resp(200, {"id": 42, "title": "Recovered"})]
        with mock.patch("requests.get", side_effect=responses) as req_mock, \
             mock.patch("time.sleep"):
            detail = scraper._fetch_detail(42)

        assert req_mock.call_count == 2
        assert detail["title"] == "Recovered"
        assert _strip_html("<p>City&#8217;s RFP &mdash; Phase&nbsp;1</p>") == "City\u2019s RFP \u2014 Phase 1"

    def test_pdfless_bid_reenriches_when_description_changes(self):
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        old_desc = (
            "The City of San Diego seeks bids for park landscaping and irrigation "
            "maintenance across municipal parks with annual mowing and tree trimming."
        )
        new_desc = (
            "REVISED SCOPE: The City of San Diego now requires CSLB C-27 landscaping "
            "license plus DIR registration and prevailing wage compliance for all park work."
        )
        raw = RawScrapedEvent(
            source_id="planetbids_san_diego",
            source_event_id="PB-rev-1",
            source_url="https://pbsystem.planetbids.com/portal/17950/bo/bo-detail/rev-1",
            title="Park Maintenance",
            description=new_desc,
            issuing_agency="City of San Diego",
            attachment_urls=[],
        )
        prior = EnrichedEvent(
            id=make_event_id("planetbids_san_diego", "PB-rev-1"),
            source_id="planetbids_san_diego",
            source_event_id="PB-rev-1",
            source_url=raw.source_url,
            title="Park Maintenance",
            description=old_desc,
            attachment_urls=[],
            key_requirements_summary="Old landscaping summary.",
            naics_codes=["561730"],
        )
        fresh_ext = AttachmentExtraction(
            naics_codes=["561730"],
            licenses_required=["CSLB C-27"],
            key_requirements_summary="Revised summary requiring C-27.",
        )
        with mock.patch.object(runner, "load_existing_manifest", return_value={prior.id: prior}), \
             mock.patch.object(runner, "enrich_event", return_value=fresh_ext) as enrich_mock:
            out = runner._enrich_or_carry_forward([raw], "planetbids_san_diego", object())

        assert enrich_mock.call_count == 1
        assert out[raw.source_event_id]["licenses_required"] == ["CSLB C-27"]

    def test_removing_last_pdf_triggers_reenrich_even_with_same_description(self):
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        same_desc = (
            "The City of San Diego seeks bids for park landscaping and irrigation "
            "maintenance across municipal parks with annual mowing and tree trimming."
        )
        raw = RawScrapedEvent(
            source_id="planetbids_san_diego",
            source_event_id="PB-rm-pdf",
            source_url="https://pbsystem.planetbids.com/portal/17950/bo/bo-detail/rm-pdf",
            title="Park Maintenance",
            description=same_desc,
            issuing_agency="City of San Diego",
            attachment_urls=[],
        )
        prior = EnrichedEvent(
            id=make_event_id("planetbids_san_diego", "PB-rm-pdf"),
            source_id="planetbids_san_diego",
            source_event_id="PB-rm-pdf",
            source_url=raw.source_url,
            title="Park Maintenance",
            description=same_desc,
            attachment_urls=["https://example.gov/removed.pdf"],
            key_requirements_summary="Old PDF-derived summary.",
            naics_codes=["561730"],
        )
        fresh_ext = AttachmentExtraction(
            naics_codes=["561730"],
            key_requirements_summary="Description-derived summary.",
        )
        with mock.patch.object(runner, "load_existing_manifest", return_value={prior.id: prior}), \
             mock.patch.object(runner, "enrich_event", return_value=fresh_ext) as enrich_mock:
            out = runner._enrich_or_carry_forward([raw], "planetbids_san_diego", object())

        assert enrich_mock.call_count == 1
        assert out[raw.source_event_id]["key_requirements_summary"] == "Description-derived summary."

    def test_run_site_enforces_batch_limit_for_non_paginated_scrapers(self):
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.orchestrator import runner

        fake_events = [
            RawScrapedEvent(
                source_id="bidsync_all_ca",
                source_event_id=f"bs-{i}",
                source_url=f"https://bidsync.example/{i}",
                title=f"Bid {i}",
                description="Short",
                issuing_agency="City of Fresno",
            )
            for i in range(10)
        ]

        class _FakeScraper:
            async def run(self):
                return list(fake_events)

        with mock.patch.object(runner, "get_scraper", return_value=_FakeScraper()):
            out = asyncio.run(
                runner.run_site(
                    "bidsync_all_ca",
                    skip_enrich=True,
                    skip_upload=True,
                    batch_offset=2,
                    batch_size=3,
                )
            )
        assert [e.source_event_id for e in out] == ["bs-2", "bs-3", "bs-4"]

    def test_opengov_oversized_pdf_retains_source_url(self):
        import unittest.mock as mock
        from webscraping.v2.scrapers import opengov as og

        cfg = SiteConfig(
            site_id="opengov_pasadena",
            name="City of Pasadena",
            url="https://procurement.opengov.com/portal/pasadena",
            scraper_type=ScraperType.STRUCTURED,
            config={"slug": "pasadena"},
        )
        scraper = og.OpenGovScraper(cfg)
        ev = RawScrapedEvent(
            source_id="opengov_pasadena",
            source_event_id="OG-big",
            source_url="https://procurement.opengov.com/portal/pasadena/projects/1",
            title="Large Plan Set",
            description="Plan set",
            issuing_agency="City of Pasadena",
        )
        big_url = "https://cdn.example.gov/plans.pdf"
        detail = {
            "attachments": [{"url": big_url, "filename": "plans.pdf"}],
        }

        class _BigResp:
            ok = True

            def iter_content(self, chunk_size=65536):
                yield b"a" * 600
                yield b"b" * 600

        with mock.patch.object(og, "MAX_PDF_BYTES", 1000), \
             mock.patch("webscraping.v2.pipeline.enrich._is_safe_url", return_value=True), \
             mock.patch("requests.get", return_value=_BigResp()):
            scraper._download_attachments(ev, detail)

        assert big_url in ev.attachment_urls
        assert "plans.pdf" not in (ev.raw_metadata.get("attachment_texts") or {})


class TestBonfireScraper:
    """Unit tests for the multi-tenant Bonfire Procurement JSON API scraper."""

    def test_bonfire_registered_in_site_registry_and_factory(self):
        from webscraping.v2.orchestrator.runner import SITE_REGISTRY, get_scraper
        from webscraping.v2.scrapers.bonfire import BONFIRE_AGENCIES, BonfireScraper

        assert len(BONFIRE_AGENCIES) >= 16
        for sid in ("bonfire_lawa", "bonfire_emwd", "bonfire_mtc", "bonfire_egusd"):
            assert sid in SITE_REGISTRY
            scraper = get_scraper(SITE_REGISTRY[sid])
            assert isinstance(scraper, BonfireScraper)

    def test_bonfire_build_event_and_department_resolution(self):
        from webscraping.v2.scrapers.bonfire import BonfireScraper

        cfg = SiteConfig(
            site_id="bonfire_lawa",
            name="Los Angeles World Airports (LAWA)",
            url="https://lawa.bonfirehub.com/portal/?tab=openOpportunities",
            scraper_type=ScraperType.API,
            config={
                "subdomain": "lawa",
                "name": "Los Angeles World Airports (LAWA)",
                "location": "Los Angeles, CA",
            },
        )
        scraper = BonfireScraper(cfg)
        project = {
            "ProjectID": "255508",
            "ReferenceID": "0540-2026-09-RFP-233261",
            "ProjectName": "LAWA Terminal HVAC Modernization",
            "DateClose": "2026-12-31 22:00:00",
            "DepartmentID": "7762",
        }
        ev = scraper._build_event(project, {"7762": "Operations & Maintenance"})
        assert ev is not None
        assert ev.source_event_id == "0540-2026-09-RFP-233261"
        assert ev.source_url == "https://lawa.bonfirehub.com/opportunities/255508"
        assert ev.due_date == "2026-12-31T22:00:00Z"
        assert ev.procurement_type == "RFP"
        assert "Operations & Maintenance" in ev.description
        assert "Los Angeles, CA" in ev.description
        assert ev.raw_metadata["department"] == "Operations & Maintenance"

    def test_bonfire_scrape_pagination_and_retry(self):
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.scrapers.bonfire import BonfireScraper

        cfg = SiteConfig(
            site_id="bonfire_emwd",
            name="Eastern Municipal Water District",
            url="https://emwd.bonfirehub.com/portal/?tab=openOpportunities",
            scraper_type=ScraperType.API,
            min_request_interval_ms=0,
            config={"subdomain": "emwd", "name": "Eastern Municipal Water District"},
        )
        scraper = BonfireScraper(cfg, batch_offset=1, batch_size=2)

        payload = {
            "success": 1,
            "payload": {
                "departments": {"1": {"DepartmentName": "Engineering"}},
                "projects": {
                    "10": {"ProjectID": "10", "ReferenceID": "IFB-10", "ProjectName": "Pipe A", "DepartmentID": "1"},
                    "11": {"ProjectID": "11", "ReferenceID": "RFQ-11", "ProjectName": "Pump B", "DepartmentID": "1"},
                    "12": {"ProjectID": "12", "ReferenceID": "RFP-12", "ProjectName": "Tank C", "DepartmentID": "1"},
                },
            },
        }

        class _Resp:
            def __init__(self, code, data=None):
                self.status_code = code
                self._data = data or {}

            def raise_for_status(self):
                if self.status_code >= 400:
                    raise RuntimeError(f"HTTP {self.status_code}")

            def json(self):
                return self._data

        with mock.patch("requests.get", side_effect=[_Resp(503), _Resp(200, payload)]) as get_mock, \
             mock.patch("time.sleep"):
            events = asyncio.run(scraper.run())

        assert get_mock.call_count == 2
        assert scraper.total_available == 3
        assert [e.source_event_id for e in events] == ["RFQ-11", "RFP-12"]
        assert events[0].procurement_type == "RFQ"

    def test_bonfire_subdomain_extraction(self):
        from webscraping.v2.agents.spec_onboarding import _extract_bonfire_subdomain

        assert _extract_bonfire_subdomain("https://lawa.bonfirehub.com/portal/?tab=openOpportunities") == "lawa"
        assert _extract_bonfire_subdomain("https://EMWD.bonfirehub.com/opportunities/123") == "emwd"
        assert _extract_bonfire_subdomain("https://example.gov/bids") is None


class TestSAMGovScraper:
    """Unit tests for the SAM.gov Opportunities Public API v2 scraper."""

    def test_sam_gov_registered_in_site_registry_and_factory(self):
        from webscraping.v2.orchestrator.runner import SITE_REGISTRY, get_scraper
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper

        assert "sam_gov_ca" in SITE_REGISTRY
        scraper = get_scraper(SITE_REGISTRY["sam_gov_ca"])
        assert isinstance(scraper, SAMGovScraper)

    def test_sam_gov_build_event_and_normalize_merges_native_naics_and_set_asides(self):
        from webscraping.v2.pipeline.normalize import normalize_event
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper, get_sam_gov_site_configs

        cfg = get_sam_gov_site_configs()["sam_gov_ca"]
        scraper = SAMGovScraper(cfg, api_key="test-key")
        item = {
            "noticeId": "abc123notice",
            "solicitationNumber": "N62473-26-R-0042",
            "title": "NAVFAC Southwest Runway Paving & Electrical Upgrade",
            "fullParentPathName": "DEPT OF DEFENSE.DEPT OF THE NAVY.NAVFAC SOUTHWEST",
            "postedDate": "2026-12-01",
            "responseDeadLine": "2027-01-15T22:00:00-08:00",
            "type": "Combined Synopsis/Solicitation",
            "naicsCode": "237310",
            "classificationCode": "Y1LZ",
            "typeOfSetAside": "SBA",
            "typeOfSetAsideDescription": "Total Small Business Set-Aside (FAR 19.5)",
            "active": "Yes",
            "uiLink": "https://sam.gov/opp/abc123notice/view",
            "placeOfPerformance": {
                "city": {"name": "SAN DIEGO"},
                "state": {"code": "CA"},
                "zip": "92132",
            },
            "pointOfContact": [
                {
                    "type": "secondary",
                    "fullName": "Backup Person",
                    "email": "backup@navy.mil",
                },
                {
                    "type": "primary",
                    "fullName": "Jane Contracting",
                    "email": "jane.contracting@navy.mil",
                    "phone": "619-555-0100",
                },
            ],
            "resourceLinks": [
                "https://sam.gov/api/prod/opps/v3/opportunities/resources/files/file1/download"
            ],
            "award": {
                "number": "N6247326C0001",
                "amount": "2500000.50",
                "date": "2026-12-10",
                "awardee": {
                    "name": "Pacific Civil Builders LLC",
                    "location": {
                        "city": {"name": "San Diego"},
                        "state": {"code": "CA"},
                        "zip": "92101",
                    },
                },
            },
        }

        raw = scraper._build_event(item)
        assert raw is not None
        assert raw.source_event_id == "abc123notice"
        assert raw.raw_metadata["solicitation_number"] == "N62473-26-R-0042"
        assert raw.source_url == "https://sam.gov/opp/abc123notice/view"
        assert raw.issuing_agency == "Dept Of Defense - Navfac Southwest"
        assert raw.procurement_type == "RFP"
        assert raw.due_date == "2027-01-15T22:00:00-08:00"
        assert raw.contact.name == "Jane Contracting"
        assert raw.contact.email == "jane.contracting@navy.mil"
        assert len(raw.attachment_urls) == 1
        assert raw.award is not None
        assert raw.award.vendor.name == "Pacific Civil Builders LLC"
        assert raw.award.amount_cents == 250000050

        # Normalize without LLM extraction must still preserve SAM.gov's NAICS + set-aside + location
        enriched = normalize_event(raw, extraction=None)
        assert enriched.naics_codes == ["237310"]
        assert enriched.set_aside_types == ["Total Small Business Set-Aside (FAR 19.5)"]
        assert enriched.location == "San Diego, CA"

        # SAM.gov literal "No Set aside used" must not populate set_aside_types
        no_sa = scraper._build_event({
            "noticeId": "n_nosa",
            "title": "Unrestricted Federal Bid",
            "typeOfSetAsideDescription": "No Set aside used",
        })
        assert no_sa is not None
        assert normalize_event(no_sa, extraction=None).set_aside_types == []

    def test_sam_gov_pagination_retry_and_active_filter(self):
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper, get_sam_gov_site_configs

        cfg = get_sam_gov_site_configs()["sam_gov_ca"]
        cfg.min_request_interval_ms = 0
        scraper = SAMGovScraper(cfg, batch_offset=0, batch_size=2, api_key="test-key")

        page = {
            "totalRecords": 3,
            "opportunitiesData": [
                {
                    "noticeId": "n1",
                    "solicitationNumber": "SOL-1",
                    "title": "Active Bid 1",
                    "active": "Yes",
                    "reponseDeadLine": "2027-01-20T17:00:00Z",
                },
                {
                    "noticeId": "n2",
                    "solicitationNumber": "SOL-2",
                    "title": "Archived Bid",
                    "active": "No",
                },
                {
                    "noticeId": "n3",
                    "solicitationNumber": "SOL-3",
                    "title": "Active Bid 2",
                    "active": "Yes",
                },
            ],
        }

        class _Resp:
            def __init__(self, code, data=None, headers=None):
                self.status_code = code
                self._data = data or {}
                self.headers = headers or {}

            def raise_for_status(self):
                if self.status_code >= 400:
                    raise RuntimeError(f"HTTP {self.status_code}")

            def json(self):
                return self._data

        with mock.patch(
            "requests.get",
            side_effect=[_Resp(429, headers={"Retry-After": "1"}), _Resp(200, page)],
        ) as get_mock, mock.patch("time.sleep"):
            events = asyncio.run(scraper.run())

        assert get_mock.call_count == 2
        assert scraper.total_available == 3
        assert [e.source_event_id for e in events] == ["n1", "n3"]
        assert events[0].due_date == "2027-01-20T17:00:00Z"

    def _sam_page_cache_setup(self):
        import io, json
        from datetime import datetime, timezone
        from webscraping.v2.scrapers.sam_gov import get_sam_gov_site_configs

        cfg = get_sam_gov_site_configs()["sam_gov_ca"]
        cfg.min_request_interval_ms = 0
        cfg.config = {**cfg.config, "page_size": 2}
        rows = [
            {"noticeId": f"n{i}", "solicitationNumber": f"S-{i}",
             "title": f"Bid {i}", "active": "Yes"}
            for i in range(3)
        ]
        page = {
            0: {"totalRecords": 3, "opportunitiesData": rows[:2]},
            1: {"totalRecords": 3, "opportunitiesData": rows[2:]},
        }

        class FakeS3:
            def __init__(self):
                self.objects = {}
                self.puts = 0

            def get_object(self, Bucket, Key):
                if Key not in self.objects:
                    raise KeyError(Key)
                body, modified = self.objects[Key]
                return {"Body": io.BytesIO(body), "LastModified": modified}

            def put_object(self, Bucket, Key, Body, ContentType):
                self.puts += 1
                self.objects[Key] = (Body, datetime.now(timezone.utc))

        return cfg, page, FakeS3()

    def _run_sam(self, scraper, page, s3):
        import asyncio
        import unittest.mock as mock

        calls = []

        def fake_request(url, params):
            calls.append(params["offset"])
            return page[params["offset"]]

        with mock.patch.object(scraper, "_request_json", side_effect=fake_request), \
             mock.patch("webscraping.v2.scrapers.sam_gov.get_s3_client", return_value=s3):
            events = asyncio.run(scraper.run())
        return events, calls

    def test_sam_gov_batches_share_listing_page(self):
        """Batches of one run fetch each listing page from SAM.gov once."""
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper

        cfg, page, s3 = self._sam_page_cache_setup()
        first, calls1 = self._run_sam(
            SAMGovScraper(cfg, batch_offset=0, batch_size=2, api_key="k",
                          use_page_cache=True), page, s3)
        second, calls2 = self._run_sam(
            SAMGovScraper(cfg, batch_offset=2, batch_size=2, api_key="k",
                          use_page_cache=True), page, s3)

        # The first batch saves both pages at once; the second asks SAM.gov
        # for nothing.
        assert calls1 == [0, 1] and calls2 == []
        assert s3.puts == 2
        assert not any("k" == part for key in s3.objects for part in key.split("/"))
        assert [e.source_event_id for e in first] == ["n0", "n1"]
        assert [e.source_event_id for e in second] == ["n2"]

    def test_sam_gov_ignores_stale_cached_page(self):
        from datetime import datetime, timedelta, timezone
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper

        cfg, page, s3 = self._sam_page_cache_setup()
        scraper = SAMGovScraper(cfg, batch_offset=0, batch_size=2, api_key="k",
                                use_page_cache=True)
        self._run_sam(scraper, page, s3)
        for key, (body, _) in list(s3.objects.items()):
            s3.objects[key] = (body, datetime.now(timezone.utc) - timedelta(hours=7))

        _, calls = self._run_sam(
            SAMGovScraper(cfg, batch_offset=0, batch_size=2, api_key="k",
                          use_page_cache=True), page, s3)
        assert calls == [0, 1]

    def test_sam_gov_snapshot_keeps_first_batch_when_later_page_fails(self):
        """Running out of quota on page 1 must not fail the batch that only
        needs page 0, and the next batch saves page 1 once it gets it."""
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper

        cfg, page, s3 = self._sam_page_cache_setup()
        calls = []

        def quota_out_on_page_1(url, params):
            calls.append(params["offset"])
            if params["offset"] == 1:
                raise RuntimeError("SAM.gov request failed: 429")
            return page[params["offset"]]

        scraper = SAMGovScraper(cfg, batch_offset=0, batch_size=2, api_key="k",
                                use_page_cache=True)
        with mock.patch.object(scraper, "_request_json", side_effect=quota_out_on_page_1), \
             mock.patch("webscraping.v2.scrapers.sam_gov.get_s3_client", return_value=s3):
            first = asyncio.run(scraper.run())
        assert calls == [0, 1]
        assert [e.source_event_id for e in first] == ["n0", "n1"]
        assert s3.puts == 1

        second, calls2 = self._run_sam(
            SAMGovScraper(cfg, batch_offset=2, batch_size=2, api_key="k",
                          use_page_cache=True), page, s3)
        third, calls3 = self._run_sam(
            SAMGovScraper(cfg, batch_offset=2, batch_size=2, api_key="k",
                          use_page_cache=True), page, s3)
        assert calls2 == [1] and calls3 == []
        assert [e.source_event_id for e in second] == ["n2"]
        assert [e.source_event_id for e in third] == ["n2"]

    def test_sam_gov_page_cache_off_by_default(self):
        """Full scrapes and direct calls never touch S3 for listing pages."""
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper

        cfg, page, s3 = self._sam_page_cache_setup()
        _, calls1 = self._run_sam(SAMGovScraper(cfg, api_key="k"), page, s3)
        _, calls2 = self._run_sam(SAMGovScraper(cfg, api_key="k"), page, s3)
        assert calls1 == [0, 1] and calls2 == [0, 1]
        assert s3.puts == 0

    def test_sam_gov_snapshot_survives_a_shifting_listing(self):
        """A notice SAM.gov drops between batches must not push another one
        across a page boundary and out of every batch."""
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper

        cfg, page, s3 = self._sam_page_cache_setup()
        first, _ = self._run_sam(
            SAMGovScraper(cfg, batch_offset=0, batch_size=2, api_key="k",
                          use_page_cache=True), page, s3)
        # n0 is withdrawn: live page 1 is now empty, and n2 sits on page 0.
        shifted = {
            0: {"totalRecords": 2, "opportunitiesData": page[1]["opportunitiesData"]},
            1: {"totalRecords": 2, "opportunitiesData": []},
        }
        second, calls = self._run_sam(
            SAMGovScraper(cfg, batch_offset=2, batch_size=2, api_key="k",
                          use_page_cache=True), shifted, s3)
        assert calls == []
        ids = [e.source_event_id for e in first + second]
        assert ids == ["n0", "n1", "n2"]

    def test_run_site_batch_uses_sam_gov_page_cache(self):
        import inspect
        from webscraping.v2.orchestrator import runner

        src = inspect.getsource(runner.run_site_batch)
        assert "use_page_cache=True" in src

    def test_sam_gov_missing_key_raises_clear_error(self):
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper, get_sam_gov_site_configs

        cfg = get_sam_gov_site_configs()["sam_gov_ca"]
        scraper = SAMGovScraper(cfg)
        with mock.patch("webscraping.v2.scrapers.sam_gov.resolve_sam_gov_api_key", return_value=""):
            with pytest.raises(RuntimeError, match="SAM_GOV_API_KEY not configured"):
                asyncio.run(scraper.run())

    def test_sam_gov_error_redacts_api_key(self):
        import unittest.mock as mock
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper, get_sam_gov_site_configs

        cfg = get_sam_gov_site_configs()["sam_gov_ca"]
        scraper = SAMGovScraper(cfg, api_key="super-secret-sam-key-123")

        class _FailResp:
            status_code = 403
            headers = {}

            def raise_for_status(self):
                raise RuntimeError(
                    "403 Client Error for url: https://api.sam.gov/opportunities/v2/search?api_key=super-secret-sam-key-123&state=CA"
                )

        with mock.patch("requests.get", return_value=_FailResp()), mock.patch("time.sleep"):
            with pytest.raises(RuntimeError) as exc_info:
                scraper._request_json(
                    "https://api.sam.gov/opportunities/v2/search",
                    params={"api_key": "super-secret-sam-key-123", "state": "CA"},
                    max_attempts=1,
                )

        assert "super-secret-sam-key-123" not in str(exc_info.value)
        assert "api_key=REDACTED" in str(exc_info.value)

    def test_sam_gov_advances_page_index_by_one(self):
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper, get_sam_gov_site_configs

        cfg = get_sam_gov_site_configs()["sam_gov_ca"]
        cfg.min_request_interval_ms = 0
        cfg.config = {**(cfg.config or {}), "page_size": 2}
        scraper = SAMGovScraper(cfg, batch_offset=1, batch_size=3, api_key="test-key")

        page0 = {
            "totalRecords": 4,
            "opportunitiesData": [
                {"noticeId": "n0", "title": "Bid 0", "active": "Yes"},
                {"noticeId": "n1", "title": "Bid 1", "active": "Yes"},
            ],
        }
        page1 = {
            "totalRecords": 4,
            "opportunitiesData": [
                {"noticeId": "n2", "title": "Bid 2", "active": "Yes"},
                {"noticeId": "n3", "title": "Bid 3", "active": "Yes"},
            ],
        }

        class _Resp:
            def __init__(self, data):
                self.status_code = 200
                self.headers = {}
                self._data = data

            def raise_for_status(self):
                pass

            def json(self):
                return self._data

        seen_offsets = []

        def fake_get(url, params=None, **kwargs):
            seen_offsets.append(params["offset"])
            return _Resp(page0 if params["offset"] == 0 else page1)

        with mock.patch("requests.get", side_effect=fake_get):
            events = asyncio.run(scraper.run())

        assert seen_offsets == [0, 1]
        assert [e.source_event_id for e in events] == ["n1", "n2", "n3"]


if __name__ == "__main__":
    pytest.main([__file__, "-v"])


class TestMergeExtractionNulls:
    """A null from the LLM must not cost us the rest of the extraction."""

    @pytest.mark.parametrize("count", [1, 2])
    def test_null_fields_keep_other_data(self, count):
        from webscraping.v2.models import AttachmentExtraction
        from webscraping.v2.pipeline.enrich import merge_extractions
        ext = {
            "key_requirements_summary": None,
            "certifications_required": None,
            "licenses_required": ["CSLB Class A"],
        }
        result = AttachmentExtraction(**merge_extractions([ext] * count))
        assert result.key_requirements_summary == "Unknown"
        assert result.licenses_required == ["CSLB Class A"]
        assert result.certifications_required == []


class TestSAMGovOfficialFacts:
    """What SAM.gov states must win over what the LLM or an old scrape says."""

    ITEM = {
        "noticeId": "n1",
        "title": "Industry Day in San Francisco, CA",
        "naicsCode": "237310",
        "placeOfPerformance": {"city": {"name": "FRESNO"}, "state": {"code": "CA"}},
        "resourceLinks": ["https://sam.gov/files/1/download"],
    }

    def _raw(self, **overrides):
        from webscraping.v2.scrapers.sam_gov import SAMGovScraper, get_sam_gov_site_configs
        cfg = get_sam_gov_site_configs()["sam_gov_ca"]
        return SAMGovScraper(cfg, api_key="test-key")._build_event({**self.ITEM, **overrides})

    def _extraction(self, **overrides):
        from webscraping.v2.models import AttachmentExtraction
        return AttachmentExtraction(**{
            "naics_codes": ["238210"],
            "location_details": ["San Francisco, CA"],
            "set_aside_types": ["DBE"],
            "deliverables": ["Paving"],
            "key_requirements_summary": "Pave a road.",
            **overrides,
        })

    def test_place_of_performance_beats_title_and_extraction(self):
        assert normalize_event(self._raw()).location == "Fresno, CA"
        assert normalize_event(self._raw(), self._extraction()).location == "Fresno, CA"

    def test_issuing_office_is_not_called_the_place_of_performance(self):
        raw = self._raw(
            placeOfPerformance=None, officeAddress={"city": "SACRAMENTO", "state": "CA"}
        )
        assert "Place of Performance" not in raw.description
        assert normalize_event(raw, self._extraction()).location == "San Francisco, CA"

    def test_official_naics_stays_first(self):
        event = normalize_event(self._raw(), self._extraction())
        assert event.naics_codes == ["237310", "238210"]
        assert event.official_naics_codes == ["237310"]

    @pytest.mark.parametrize("fields,expected", [
        ({"typeOfSetAsideDescription": "No Set aside used"}, []),
        ({"typeOfSetAside": "NONE"}, []),
        ({"typeOfSetAside": "WOSB"}, ["WOSB Set-Aside"]),
        ({}, ["DBE"]),  # not stated, so the PDFs decide
    ])
    def test_stated_set_aside_settles_it(self, fields, expected):
        assert normalize_event(self._raw(**fields), self._extraction()).set_aside_types == expected

    def test_dropped_facts_are_not_carried_forward(self):
        from webscraping.v2.orchestrator.runner import _extraction_from_prior
        prior = normalize_event(self._raw(typeOfSetAside="WOSB"), self._extraction())
        now = self._raw(naicsCode="236220")
        event = normalize_event(now, _extraction_from_prior(prior))
        assert event.set_aside_types == []
        assert event.naics_codes == ["236220", "238210"]

    def test_changed_set_aside_forces_reenrichment(self, monkeypatch):
        from webscraping.v2.orchestrator import runner
        prior = normalize_event(self._raw(typeOfSetAside="WOSB"), self._extraction())
        monkeypatch.setattr(runner, "load_existing_manifest", lambda *a: {prior.id: prior})
        calls = []
        monkeypatch.setattr(
            runner, "enrich_event", lambda e: calls.append(e) or self._extraction()
        )
        runner._enrich_or_carry_forward([self._raw(typeOfSetAside="WOSB")], "sam_gov_ca", None)
        assert calls == []
        runner._enrich_or_carry_forward([self._raw()], "sam_gov_ca", None)
        assert len(calls) == 1

    def test_withdrawn_work_city_is_not_carried_forward(self):
        from webscraping.v2.orchestrator.runner import _extraction_from_prior
        sacramento = self._extraction(location_details=["Sacramento, CA"])
        prior = normalize_event(self._raw(), sacramento)
        assert prior.location == "Fresno, CA"
        now = self._raw(placeOfPerformance=None)
        assert normalize_event(now, _extraction_from_prior(prior)).location == "Sacramento, CA"

        # With no city in the PDFs either, Fresno still mustn't come back.
        prior = normalize_event(self._raw(), self._extraction(location_details=[]))
        assert "Fresno" not in normalize_event(now, _extraction_from_prior(prior)).location


class TestCalEprocureEventIds:
    def test_redirected_url_gives_the_same_id(self):
        from webscraping.v2.scrapers.caleprocure import canonical_event_id
        friendly = "https://caleprocure.ca.gov/event/5225/10846575-3"
        redirected = (
            "https://caleprocure.ca.gov/PSRelay/Events-BS3/event-details.aspx"
            "?Page=AUC_RESP_INQ_DTL&Action=U&AUC_ID=10846575-3&AUC_ROUND=1"
            "&BIDDER_ID=BID0000001&BUSINESS_UNIT=5225"
        )
        assert canonical_event_id(friendly) == "5225/10846575-3"
        assert canonical_event_id(redirected) == "5225/10846575-3"

    def test_spaces_in_the_number_give_the_same_id(self):
        from webscraping.v2.scrapers.caleprocure import canonical_event_id
        base = "https://caleprocure.ca.gov"
        friendly = canonical_event_id(f"{base}/event/2740/26-182%20SB")
        for space in ("%20", "+"):
            redirected = f"{base}/x/event-details.aspx?AUC_ID=26-182{space}SB&BUSINESS_UNIT=2740"
            assert canonical_event_id(redirected) == friendly == "2740/26-182%20SB"

    def test_repeated_listing_rows_are_dropped_in_order(self):
        from webscraping.v2.scrapers.caleprocure import dedupe_rows
        a = {"aucId": "1", "agency": "Caltrans"}
        b = {"aucId": "1", "agency": "CDCR"}  # same number, different agency
        assert dedupe_rows([a, b, dict(a), dict(b)]) == [a, b]


class TestLARampScraper:
    """Unit tests for the LA RAMP open-data scraper. Rows mirror real ones."""

    def _row(self, **overrides):
        row = {
            "rampid": "233500",
            "title": "IFB #25-0108 - TRANSPORTATION SERVICES - Closing: 1/14/2027 12:00 PM",
            "stagename": "Open",
            "category": "Personal Services",
            "type": "None",
            "bidpost": "2026-12-01T18:00:00.000",
            "closedate": "2027-01-14T20:00:00.000",
            "department": "Los Angeles County",
            "url": {"url": "https://www.rampla.org/s/opportunity-details?id=006X"},
        }
        row.update(overrides)
        return row

    def _scraper(self):
        from webscraping.v2.scrapers.la_ramp import LARampScraper, get_la_ramp_site_configs

        cfg = get_la_ramp_site_configs()["la_ramp"]
        cfg.min_request_interval_ms = 0
        return LARampScraper(cfg)

    def _run(self, responses):
        import asyncio
        import unittest.mock as mock

        scraper = self._scraper()
        with mock.patch("requests.get", side_effect=responses) as get_mock, \
             mock.patch("time.sleep"):
            return asyncio.run(scraper.run()), scraper, get_mock

    def _resp(self, code, rows=None):
        import unittest.mock as mock
        import requests

        resp = mock.Mock(status_code=code)
        resp.json.return_value = rows
        if code >= 400:
            resp.raise_for_status.side_effect = requests.exceptions.HTTPError(str(code))
        return resp

    def test_factory(self):
        from webscraping.v2.orchestrator.runner import SITE_REGISTRY, get_scraper
        from webscraping.v2.scrapers.la_ramp import LARampScraper

        assert isinstance(get_scraper(SITE_REGISTRY["la_ramp"]), LARampScraper)

    def test_county_row(self):
        ev = self._scraper()._build_event(self._row())
        assert ev.source_event_id == "233500"
        assert ev.title == "IFB #25-0108 - TRANSPORTATION SERVICES"
        assert ev.issuing_agency == "County of Los Angeles"
        assert ev.due_date == "2027-01-14T20:00:00Z"
        assert ev.posted_date == "2026-12-01T18:00:00Z"
        assert ev.procurement_type == "IFB"  # from the title, since type is "None"
        assert normalize_event(ev).location == "Los Angeles County, CA"

    def test_city_department_row(self):
        ev = self._scraper()._build_event(self._row(
            title="Operation of City-Owned Animal Service Centers",
            type="RFQ-Prequal", department="Animal Services", category="None",
        ))
        assert ev.issuing_agency == "City of Los Angeles - Animal Services"
        assert ev.procurement_type == "RFQ"
        assert "Category" not in ev.description
        assert normalize_event(ev).location == "Los Angeles, CA"

    @pytest.mark.parametrize("suffix,continuous", [
        (" - Closing: Continuous", True),
        (" - Closing: Continuo", True),
        (" - Closing: 6/30/2028 12:", False),
        (" - Closi", False),
    ])
    def test_closing_suffix_is_removed_even_when_cut_off(self, suffix, continuous):
        ev = self._scraper()._build_event(self._row(title="743-SH - Elevator Maintenance" + suffix))
        assert ev.title == "743-SH - Elevator Maintenance"
        assert ev.raw_metadata["continuous"] is continuous

    def test_title_ending_in_closure_is_kept(self):
        ev = self._scraper()._build_event(self._row(title="Landfill Repairs - Closure"))
        assert ev.title == "Landfill Repairs - Closure"

    def test_unlisted_rows(self):
        s = self._scraper()
        assert s._build_event(self._row(title="*CANCELLED* SOFTBALL FIELD UPGRADES")) is None
        assert s._build_event(self._row(department="Airports, Los Angeles World")) is None
        assert s.unreadable_event_ids == set()  # skipped on purpose, so may be closed

    def test_missing_close_date(self):
        row = self._row()
        del row["closedate"]
        assert self._scraper()._build_event(row).due_date is None

    def test_no_llm_enrichment(self):
        from webscraping.v2.pipeline.enrich import build_description_enrichment_text

        ev = self._scraper()._build_event(self._row(title="Long title " * 20))
        assert len(ev.description) > 120
        assert build_description_enrichment_text(ev) is None

    def test_retry(self):
        rows = [self._row(rampid=str(i)) for i in range(3)]
        events, _, get_mock = self._run([self._resp(503), self._resp(200, rows)])
        assert get_mock.call_count == 2
        assert [e.source_event_id for e in events] == ["0", "1", "2"]

    def _scrape_through_lambda(self, s3, rows):
        """Run the Lambda's single-site mode; return each stored bid's status."""
        import asyncio
        import json
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler
        from webscraping.v2.orchestrator import runner

        loop = asyncio.new_event_loop()
        try:
            with mock.patch("requests.get", return_value=self._resp(200, rows)), \
                 mock.patch.object(runner, "get_s3", return_value=s3), \
                 mock.patch.object(runner, "record_run"), \
                 mock.patch.object(runner, "notify_rfp_cache_sync"), \
                 mock.patch.object(lambda_handler, "_cleanup_tmp"), \
                 mock.patch.object(lambda_handler, "_invoke_async") as invoke, \
                 mock.patch("asyncio.get_event_loop", return_value=loop):
                resp = lambda_handler.handler({"site_id": "la_ramp"}, None)
        finally:
            loop.close()
        invoke.assert_not_called()
        assert json.loads(resp["body"])["results"]["la_ramp"]["status"] == "ok"
        return {e["source_event_id"]: e["status"] for e in json.loads(s3.body)["events"]}

    def test_single_site_lambda_closes_only_absent_bids(self):
        import io
        from botocore.exceptions import ClientError

        class FakeS3:
            body = None

            def get_object(self, **kw):
                if self.body is None:
                    raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
                return {"ETag": "x", "Body": io.BytesIO(self.body)}

            def put_object(self, **kw):
                self.body = kw["Body"].encode()

        s3 = FakeS3()
        ids = ("valid", "no_url", "no_title", "gone")
        first = self._scrape_through_lambda(s3, [self._row(rampid=i) for i in ids])
        assert set(first.values()) == {"open"}

        second = self._scrape_through_lambda(s3, [
            self._row(rampid="valid"),
            self._row(rampid="no_url", url=None),
            self._row(rampid="no_title", title=None),
        ])
        assert second == {
            "valid": "open", "no_url": "open", "no_title": "open", "gone": "closed",
        }

    def test_bad_responses_raise_so_bids_are_not_closed(self):
        import requests
        from webscraping.v2.scrapers.la_ramp import ROW_LIMIT

        with pytest.raises(requests.exceptions.HTTPError):
            self._run([self._resp(503)] * 3)
        with pytest.raises(requests.exceptions.HTTPError):
            self._run([self._resp(404)])
        for rows in ([], {"error": True}, [self._row()] * ROW_LIMIT,
                     [self._row(url=None)], [self._row(), self._row(rampid=None)]):
            with pytest.raises(RuntimeError):
                self._run([self._resp(200, rows)])


class TestSingleSiteChain:
    """Each batch starts the next one only when there is more to scrape."""

    class _Context:
        function_name = "civitas-rfp-scraper"

        def __init__(self, seconds_left=900):
            self.seconds_left = seconds_left

        def get_remaining_time_in_millis(self):
            return self.seconds_left * 1000

    def _run_chain(self, scrape, event, seconds_left=900):
        """Follow a chain to its end. Returns the offsets scraped, in order.

        `scrape(offset, size)` returns (events_scraped, total) or raises.
        """
        import asyncio
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler
        from webscraping.v2.orchestrator import runner

        queue, offsets, started_early = [event], [], []

        async def fake_batch(site_id, batch_offset, batch_size, skip_enrich):
            started_early.extend(queue)
            offsets.append(batch_offset)
            scraped, total = scrape(batch_offset, batch_size)
            return {"events_scraped": scraped, "total_events": total}

        loop = asyncio.new_event_loop()
        try:
            with mock.patch.object(runner, "run_site_batch", fake_batch), \
                 mock.patch.object(lambda_handler, "_invoke_async",
                                   side_effect=lambda c, p: queue.append(p)), \
                 mock.patch("asyncio.get_event_loop", return_value=loop):
                while queue:
                    lambda_handler.handler(queue.pop(0), self._Context(seconds_left))
                    assert len(queue) <= 1
                    assert len(offsets) < 200, "runaway chain"
        finally:
            loop.close()
        assert started_early == [], "a batch was started before the last one ended"
        return offsets

    @staticmethod
    def _portal(total):
        return lambda offset, size: (max(0, min(size, total - offset)), total)

    def _event(self, site_id="planetbids_san_diego", size=5, **extra):
        return {"site_id": site_id, "batch_offset": 0, "batch_size": size, **extra}

    @pytest.mark.parametrize("total,runs", [(3, 1), (5, 1), (7, 2), (36, 8)])
    def test_runs_match_the_listing(self, total, runs):
        offsets = self._run_chain(self._portal(total), self._event())
        assert offsets == [i * 5 for i in range(runs)]

    def test_cal_eprocure_covers_every_event(self):
        offsets = self._run_chain(self._portal(530), self._event("caleprocure", 15))
        assert offsets == list(range(0, 530, 15))

    def test_empty_portal_is_checked_twice(self):
        assert self._run_chain(self._portal(0), self._event()) == [0, 5]

    def test_first_listing_that_does_not_load_is_not_the_end(self):
        scrape = lambda o, s: (0, 0) if o == 0 else (min(s, 40 - o), 40)
        offsets = self._run_chain(scrape, self._event("caleprocure", 15))
        assert offsets == [0, 15, 30]

    def test_partly_failed_batch_does_not_shift_the_next_one(self):
        offsets = self._run_chain(lambda o, s: (3, 20), self._event())
        assert offsets == [0, 5, 10, 15]

    def test_one_bad_batch_is_skipped(self):
        def scrape(offset, size):
            if offset == 5:
                raise RuntimeError("page crashed")
            if offset == 15:
                return 0, 0  # portal briefly blocked us
            return 5, 30
        assert self._run_chain(scrape, self._event()) == [0, 5, 10, 15, 20, 25]

    def test_two_bad_batches_in_a_row_stop_the_chain(self):
        def scrape(offset, size):
            if offset >= 10:
                raise RuntimeError("login rejected")
            return 5, 600
        assert self._run_chain(scrape, self._event()) == [0, 5, 10, 15]

    def test_portal_that_never_works_gets_two_tries(self):
        def scrape(offset, size):
            raise RuntimeError("down")
        assert self._run_chain(scrape, self._event()) == [0, 5]

    def test_opengov_over_report_stops_after_open_bids(self):
        # Says 1,424, but only the first 15 are open.
        scrape = lambda o, s: (max(0, min(s, 15 - o)), 1424)
        assert self._run_chain(scrape, self._event("opengov_pasadena", 6)) == [0, 6, 12, 18, 24]

    def test_over_report_is_capped(self):
        offsets = self._run_chain(lambda o, s: (s, 1424), self._event("opengov_pasadena", 6))
        assert offsets == list(range(0, 60, 6))

    def test_caller_can_stop_early(self):
        offsets = self._run_chain(self._portal(100), self._event(expected_total=10))
        assert offsets == [0, 5]

    def _slow_batch(self, event, fail=False, early=1):
        """Run one batch that outlasts its handover time.

        `early` is how many batches it should start before it ends.
        """
        import asyncio
        import time
        import unittest.mock as mock
        from webscraping.v2.deploy import lambda_handler
        from webscraping.v2.orchestrator import runner

        fired, fired_while_running = [], []

        async def slow(**kwargs):
            time.sleep(0.3)  # blocks the event loop, as enrichment does
            fired_while_running.extend(fired)
            if fail:
                raise RuntimeError("too slow")
            return {"events_scraped": 5, "total_events": 50}

        loop = asyncio.new_event_loop()
        try:
            with mock.patch.object(runner, "run_site_batch",
                                   lambda site_id, **kw: slow(**kw)), \
                 mock.patch.object(lambda_handler, "_invoke_async",
                                   side_effect=lambda c, p: fired.append(p)), \
                 mock.patch("asyncio.get_event_loop", return_value=loop):
                lambda_handler.handler(
                    event, self._Context(lambda_handler.CHAIN_HANDOVER_SECONDS + 0.05))
        finally:
            loop.close()
        assert len(fired_while_running) == early
        return fired

    @pytest.mark.parametrize("fail", [False, True])
    def test_slow_batch_hands_over_once_before_timeout(self, fail):
        fired = self._slow_batch(self._event(expected_total=50), fail)
        assert [p["batch_offset"] for p in fired] == [5]
        assert fired[0]["expected_total"] == 50
        assert fired[0]["failed_batches"] == 1

    def test_second_slow_batch_still_continues_if_it_succeeds(self):
        event = self._event(expected_total=50, failed_batches=1)
        fired = self._slow_batch(event, early=0)
        assert [(p["batch_offset"], p["failed_batches"]) for p in fired] == [(5, 0)]

    def test_second_slow_batch_ends_the_chain_if_it_fails(self):
        event = self._event(expected_total=50, failed_batches=1)
        assert self._slow_batch(event, fail=True, early=0) == []
