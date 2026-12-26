// The snapshot leaves the production node, so a column gets into it only by being named here.
// 'copy' ships the value; { replace } ships a constant where the source value is non-NULL and NULL where it is
// NULL (the column stays, so code that selects it still runs, and row-level CHECKs on NULL-ness still hold). A source column missing from this map makes
// buildSnapshot throw: a new migration must decide, in this file, whether its column may leave.
export type ColumnPolicy = 'copy' | { replace: string | number | null };
export type SnapshotAllowlist = Record<string, Record<string, ColumnPolicy>>;

const copy = (...names: string[]): Record<string, ColumnPolicy> =>
  Object.fromEntries(names.map((n) => [n, 'copy' as const]));

export const SNAPSHOT_ALLOWLIST: SnapshotAllowlist = {
  beers: {
    ...copy('id', 'untappd_id', 'name', 'brewery', 'style', 'abv', 'rating_global',
      'normalized_name', 'normalized_brewery', 'untappd_lookup_at', 'untappd_lookup_count',
      'rating_refresh_at', 'rating_refresh_count', 'web_tried_at', 'rearm_count',
      'rating_checked_at'),
    // 'checkin' on a row says "one of our users drank this" (spec probe П1).
    untappd_id_source: { replace: null },
  },
  beer_aliases: copy('id', 'beer_id', 'brewery', 'name', 'brewery_text', 'name_text', 'abv_key',
    'created_at'),
  enrich_failures: copy('beer_id', 'brewery', 'name', 'search_url', 'outcome', 'candidates_count',
    'candidates_summary', 'fail_count', 'last_at', 'source_url', 'review_class', 'review_note',
    'reviewed_at', 'retired_at', 'issue_number', 'unlocked_at', 'unrescued_at', 'unrescued_issue',
    'rescued_issue', 'rescued_at', 'rescued_bid', 'rescued_brewery', 'rescued_name', 'rescued_abv',
    'rescued_lookup_count', 'rescued_lookup_at', 'rescued_rearm_count', 'rescued_probed_at',
    'real_failure_count', 'rescued_real_failure_count', 'decision_id'),
  match_links: copy('id', 'ontap_ref', 'brewery_ref', 'untappd_beer_id', 'confidence',
    'reviewed_by_user', 'merged_at'),
  taps: copy('id', 'snapshot_id', 'tap_number', 'beer_ref', 'brewery_ref', 'abv', 'ibu', 'style',
    'u_rating'),
  tap_snapshots: copy('id', 'pub_id', 'snapshot_at'),
  pubs: copy('id', 'slug', 'name', 'address', 'lat', 'lon', 'city'),
  legacy_orphan_dispositions: {
    ...copy('id', 'beer_id', 'issue_number', 'card_brewery', 'card_name', 'card_abv',
      'brewery_text', 'name_text', 'abv_key', 'failure_source_url', 'reason', 'evidence_url',
      'inactive_at', 'reopened_at', 'reopening_reason', 'reopening_evidence_url'),
    // The owner's logins (spec probe П1).
    operator: { replace: 'redacted' },
    reopening_operator: { replace: 'redacted' },
  },
  schema_version: copy('version'),
};
