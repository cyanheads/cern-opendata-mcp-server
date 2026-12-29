/**
 * @fileoverview The Record output schema shared by `cern_opendata_get_records`
 * (one entry of `records[]`) and the `cern-opendata://record/{recid}`
 * resource, the record type schema and its text rendering shared with
 * `cern_opendata_search_records` and `cern_opendata_get_analysis_env`, and the
 * portal timestamp fields shared with `cern_opendata_search_records`. Mirrors
 * `RecordShape` in the service types; strings are relayed as the portal sent
 * them, and absent upstream fields are omitted, never defaulted.
 * @module mcp-server/record-schema
 */

import { z } from '@cyanheads/mcp-ts-core';
import { productionMetadataShape } from '@/services/cern-opendata/production-metadata.js';
import { inline, NOT_AVAILABLE } from '@/services/cern-opendata/text.js';
import { LINK_SOURCES } from '@/services/cern-opendata/types.js';

/** File counts by availability state, `{ online?, on_demand? }`. */
export const AvailabilityCountsSchema = z
  .object({
    online: z.number().optional().describe('Files on disk, downloadable now.'),
    on_demand: z
      .number()
      .optional()
      .describe("Files on tape, requested on the record's portal page before download."),
  })
  .describe('Portal-reported file availability counts.');

/** A record's type: `{ primary, secondary[] }`. */
export const RecordTypeSchema = z
  .object({
    primary: z
      .string()
      .describe(
        'Dataset, Software, Environment, Documentation, Supplementaries or News; empty when unstated.',
      ),
    secondary: z
      .array(z.string().describe('One secondary type.'))
      .describe('Secondary types (Collision, Simulated, etc.); empty when none.'),
  })
  .describe('Portal record classification.');

/**
 * A record type for an inline slot, `Dataset (Collision, Derived)`: the
 * secondaries follow the primary in parentheses, and `Not available` stands in
 * for a primary the record does not state, secondaries still listed.
 */
export function renderRecordType({ primary, secondary }: z.infer<typeof RecordTypeSchema>): string {
  const label = primary === '' ? NOT_AVAILABLE : inline(primary);
  return secondary.length > 0 ? `${label} (${secondary.map(inline).join(', ')})` : label;
}

/** The portal's `created` and `updated`, shared by search hits and the Record shape. */
export const portalTimestampsShape = {
  created: z
    .string()
    .optional()
    .describe(
      "When the portal's current database stored the record, as sent; for records released before November 2024, an ingest date (mostly late 2024), not the release date.",
    ),
  updated: z.string().optional().describe("The record's last revision on the portal, as sent."),
};

/** The Record shape (one `cern_opendata_get_records` entry, or the record resource). */
export const RecordSchema = z
  .object({
    ...productionMetadataShape,
    id: z.string().describe('Portal id: recid for records, slug for docs and news.'),
    kind: z.enum(['record', 'doc']).describe('doc for docs and news (slug); record otherwise.'),
    recid: z
      .string()
      .optional()
      .describe('Recid: digits (6004) or prefixed digits (atlas-160006); absent on docs and news.'),
    slug: z.string().optional().describe('Documentation or news slug; absent on records.'),
    matched_inputs: z
      .array(z.string().describe('One input id.'))
      .describe('Requested ids resolving here, as given.'),
    title: z.string().optional().describe('Title as the portal states it.'),
    title_additional: z
      .string()
      .optional()
      .describe('Secondary title; included in the citation when present.'),
    type: RecordTypeSchema,
    experiment: z
      .array(z.string().describe('One experiment name.'))
      .optional()
      .describe('Experiments, such as CMS or ATLAS.'),
    collections: z
      .array(z.string().describe('One collection name.'))
      .optional()
      .describe('Exact, case-sensitive collections for the search collection filter.'),
    date_created: z
      .array(z.string().describe('One year or date.'))
      .optional()
      .describe('Data-taking or creation years.'),
    run_period: z
      .array(z.string().describe('One run period.'))
      .optional()
      .describe('Run periods, such as Run2012B.'),
    run_numbers: z
      .array(z.string().describe('One run number.'))
      .optional()
      .describe('Covered run numbers, as strings.'),
    collaboration: z
      .object({
        name: z.string().describe('Collaboration name.'),
        recid: z.string().optional().describe('Record id of the collaboration page.'),
      })
      .optional()
      .describe('The collaboration that released the record.'),
    authors: z
      .array(
        z
          .object({
            name: z.string().describe('Author name.'),
            orcid: z.string().optional().describe('ORCID iD, when the record states one.'),
          })
          .describe('One author.'),
      )
      .optional()
      .describe('Authors; a news page author string becomes one entry.'),
    doi: z.string().optional().describe('DOI to cite, such as 10.7483/OPENDATA.CMS.YLIC.86ZZ.'),
    date_published: z.string().optional().describe('Publication date on the portal.'),
    date_reprocessed: z.string().optional().describe('Reprocessing date, for reprocessed data.'),
    ...portalTimestampsShape,
    availability: z
      .string()
      .optional()
      .describe('Record-level availability: online, partial, ondemand or requested.'),
    collision_energy: z.string().optional().describe('Collision energy, such as 8TeV.'),
    collision_type: z.string().optional().describe('Collision type, such as pp or PbPb.'),
    distribution: z
      .object({
        formats: z
          .array(z.string().describe('One file format or data tier.'))
          .describe('File formats and data tiers, such as aod or nanoaod; empty when none.'),
        number_entries: z.number().optional().describe('Published number of dataset entries.'),
        number_events: z.number().optional().describe('Number of events.'),
        number_files: z.number().optional().describe('Number of files.'),
        size_in_bytes: z.number().optional().describe('Total size in bytes.'),
      })
      .optional()
      .describe('Formats, event/file counts and byte size.'),
    availability_details: AvailabilityCountsSchema.optional().describe(
      'Portal-reported online/on-demand file counts.',
    ),
    abstract_html: z.string().optional().describe('Abstract, HTML as the portal sent it.'),
    methodology_html: z.string().optional().describe('Methodology, HTML as the portal sent it.'),
    usage_html: z.string().optional().describe('Usage instructions, HTML as the portal sent it.'),
    validation_html: z
      .string()
      .optional()
      .describe('Validation notes, HTML as the portal sent it.'),
    note_html: z.string().optional().describe('Notes, HTML as the portal sent it.'),
    use_with_html: z
      .string()
      .optional()
      .describe('What the record is used with, HTML as the portal sent it.'),
    pileup_html: z
      .string()
      .optional()
      .describe(
        'Pile-up mixing, original HTML; pile-up datasets appear in links with source pileup.',
      ),
    links: z
      .array(
        z
          .object({
            source: z.enum(LINK_SOURCES).describe('The metadata section the link came from.'),
            recid: z.string().optional().describe('Linked record id.'),
            url: z.string().optional().describe('Linked URL; portal-relative paths start with /.'),
            description: z
              .string()
              .optional()
              .describe(
                'Link text as the portal states it; for a pile-up link, the pile-up dataset path.',
              ),
          })
          .describe('One link.'),
      )
      .describe('Metadata and software links, with origin in source; empty when none.'),
    relations: z
      .array(
        z
          .object({
            type: z
              .string()
              .describe(
                'Portal relation (isParentOf, isChildOf, isRelatedTo), inconsistently applied upstream.',
              ),
            recid: z.string().optional().describe('Related record id.'),
            doi: z.string().optional().describe('Related record DOI.'),
            title: z.string().optional().describe('Related record title.'),
            description: z.string().optional().describe('Relation description.'),
          })
          .describe('One related record.'),
      )
      .describe('Related records, relayed verbatim; empty when none.'),
    system_details: z
      .object({
        release: z.string().optional().describe('Software release, such as a CMSSW version.'),
        global_tag: z.string().optional().describe('Conditions global tag.'),
        container_images: z
          .array(
            z
              .object({
                name: z.string().describe('Image name.'),
                registry: z.string().optional().describe('Image registry, when stated.'),
              })
              .describe('One container image.'),
          )
          .optional()
          .describe('Container images for the analysis environment (separately licensed).'),
        environment_recid: z
          .string()
          .optional()
          .describe('Environment or Software record id as stated in system_details.'),
        description: z
          .string()
          .optional()
          .describe('Environment description, HTML as the portal sent it.'),
      })
      .optional()
      .describe('Software environment; cern_opendata_get_analysis_env expands it.'),
    source_code_repository_url: z.string().optional().describe('Source code repository URL.'),
    dataset_semantics: z
      .object({
        html_url: z.string().optional().describe('Dataset semantics page (HTML).'),
        json_url: z.string().optional().describe('Dataset semantics (JSON).'),
      })
      .optional()
      .describe('Dictionary links. Use variable_query in cern_opendata_get_records.'),
    variables: z
      .array(
        z
          .object({
            variable: z.string().describe('Variable or branch name.'),
            tree: z.string().optional().describe('ROOT tree.'),
            counter: z.string().optional().describe('Array length branch.'),
            type: z.string().optional().describe('Data type.'),
            unit: z.string().optional().describe('Unit.'),
            description_html: z.string().optional().describe('Original HTML or branch text.'),
          })
          .describe('One variable.'),
      )
      .optional()
      .describe('Inline dictionary or variable_query page.'),
    variables_matched: z.number().optional().describe('Matches before paging.'),
    variables_total: z.number().optional().describe('Dictionary size before filtering.'),
    category: z
      .object({
        primary: z
          .string()
          .describe(
            'Exact physics category for the search category filter (Standard Model Physics, Higgs, etc.).',
          ),
        secondary: z
          .array(z.string().describe('One subcategory.'))
          .describe('Subcategories, such as Top physics; empty when none.'),
        source: z.string().optional().describe('Who assigned the category, when stated.'),
      })
      .optional()
      .describe('Physics category of the dataset.'),
    keywords: z
      .array(z.string().describe('One keyword.'))
      .optional()
      .describe('Keywords, case as stored (the search keywords filter).'),
    magnet_polarity: z
      .string()
      .optional()
      .describe('LHCb: magnet polarity during data taking, MagDown or MagUp.'),
    stripping: z
      .object({
        stream: z.string().optional().describe('Stripping stream, such as DIMUON.'),
        version: z.string().optional().describe('Stripping version, such as stripping21r1.'),
      })
      .optional()
      .describe('LHCb dataset/stripping-page stream and version.'),
    short_description: z
      .string()
      .optional()
      .describe('Docs and news: the short description, as received.'),
    tags: z.array(z.string().describe('One tag.')).optional().describe('Docs and news: tags.'),
    body: z
      .string()
      .optional()
      .describe(
        'Docs/news markdown: up to 30,000 characters (UTF-16 code units) from body_offset.',
      ),
    body_format: z.string().optional().describe('Docs and news: body format, such as md.'),
    body_length: z
      .number()
      .optional()
      .describe('Whole docs/news body length in UTF-16 code units.'),
    body_offset: z
      .number()
      .optional()
      .describe('Docs/news slice start in UTF-16 code units; 0 is the body start.'),
    body_next_offset: z
      .number()
      .optional()
      .describe(
        'Next docs/news slice start; absent at end. Pass as body_offset with this id alone to continue.',
      ),
    body_truncated: z
      .boolean()
      .optional()
      .describe('More docs/news body follows; continue at body_next_offset.'),
    license: z
      .object({
        id: z.string().optional().describe('SPDX-style license id, such as CC0-1.0.'),
        basis: z
          .enum(['record', 'cern_terms_default', 'not_stated'])
          .describe(
            'record: explicit license; cern_terms_default: Dataset without its own license, CC0 under CERN Open Data Terms of Use; not_stated: unstated.',
          ),
        statement: z.string().describe('The license statement to relay.'),
      })
      .describe('License of the record content.'),
    citation: z
      .object({
        text: z.string().describe('Ready citation built from the record fields.'),
        doi: z.string().describe('The DOI to cite.'),
        request: z.string().describe("CERN's citation request."),
      })
      .optional()
      .describe('Citation; present only when the record has a DOI.'),
    portal_url: z.string().describe('The record or documentation page on opendata.cern.ch.'),
  })
  .describe('Record metadata, license and citation; no file lists.');
