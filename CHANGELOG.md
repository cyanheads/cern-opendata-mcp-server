# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-12-28

CMS dataset selections now respect run membership and report integrated luminosity where available. Search NanoAOD branches directly from a record.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-12-20

Search retries preserve the starting match and can return more results per page.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-12-17

Large search pages and record lookups read to the call deadline and fail as response_too_large with a smaller request; hits and records carry created and updated; get_validated_runs adds run totals and a one-bound notice; trigger-path pages point unnamed paths to a dataset search

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-12-03 · ⚠️ Breaking

Resolve CERN record aliases and match trigger path titles

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-11-21 · ⚠️ Breaking

CERN searches and file listings return larger pages, and records include published production steps and cross sections.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-30

Image references survive HTML conversion, schema descriptions are shorter, and a published guide connects the CERN Open Data analysis workflow.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-10-18

A limit or id batch past a tool's cap is served at the cap, resolved records are cached for 15 minutes, a JSON-stringified list is read as the array, HTML tables render row by row, and guide quotes and facet buckets disclose what they cut.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-02 · ⚠️ Breaking

cern_opendata_get_records holds each response to 64,000 bytes and reads long bodies by offset, search gains physics-category, keyword and LHCb filters, and prefixed recids such as atlas-160006 work on every recid input.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-10-01

First published release — seven read-only tools and a record resource over the CERN Open Data Portal: faceted search, records with license and citation, file manifests, analysis environments, CMS good-run lists and HLT trigger paths.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-09-29

Unpublished project scaffold from @cyanheads/mcp-ts-core — no package was released under this version.
