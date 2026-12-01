// Clusters a pass's diff records by fingerprint and ranks them. The
// biggest cluster is fixed first: a request records only its first
// divergence, so a frequent early bug hides the ones behind it.
import type { Fingerprint } from "./compare.ts";
import type { ShadowRecord } from "./shadow.ts";
import { FEATURE_FLAGS, type FeatureFlag } from "./traffic.ts";

export interface Cluster {
  key: string;
  count: number;
  /** Share of the compared requests. */
  share: number;
  fingerprint: Fingerprint;
  samples: Pick<Fingerprint, "piece_index" | "pieces" | "legacy_len" | "port_len" | "first_diff_byte">[];
  /** Feature flags every hit had: the stratum the bug lives in. */
  stratum: FeatureFlag[];
  builds: string[];
}

export interface PassSummary {
  total: number;
  compared: number;
  matched: number;
  diffs: number;
  /** Differences an engineer approved as deliberate: not counted as mismatches. */
  exempt: number;
  errors: number;
  modelCalls: number;
  matchRate: number;
  /** Requests the port served (cutover), and how many of those diverged. */
  portServed: number;
  portDiffs: number;
}

export function summarize(records: ShadowRecord[]): PassSummary {
  const matched = records.filter((r) => r.outcome === "match").length;
  const diffs = records.filter((r) => r.outcome === "diff").length;
  const exempt = records.filter((r) => r.outcome === "exempt").length;
  const compared = matched + diffs;
  const served = records.filter((r) => r.served_by === "port");
  return {
    total: records.length,
    compared,
    matched,
    diffs,
    exempt,
    errors: records.filter((r) => r.outcome === "error").length,
    modelCalls: records.filter((r) => r.model_called).length,
    matchRate: compared === 0 ? 1 : matched / compared,
    portServed: served.length,
    portDiffs: served.filter((r) => r.outcome === "diff").length,
  };
}

export function clusters(records: ShadowRecord[]): Cluster[] {
  const compared = records.filter((r) => r.outcome === "match" || r.outcome === "diff").length;
  const byKey = new Map<string, ShadowRecord[]>();
  for (const r of records) {
    if (r.outcome !== "diff" || !r.fingerprint) continue;
    byKey.set(r.fingerprint.key, [...(byKey.get(r.fingerprint.key) ?? []), r]);
  }
  return [...byKey.entries()]
    .map(([key, hits]) => ({
      key,
      count: hits.length,
      share: hits.length / compared,
      fingerprint: hits[0]!.fingerprint!,
      samples: hits.slice(0, 8).map(({ fingerprint: f }) => ({
        piece_index: f!.piece_index,
        pieces: f!.pieces,
        legacy_len: f!.legacy_len,
        port_len: f!.port_len,
        first_diff_byte: f!.first_diff_byte,
      })),
      stratum: FEATURE_FLAGS.filter((flag) => hits.every((h) => h.features[flag])),
      builds: [...new Set(hits.map((h) => h.build))],
    }))
    .sort((a, b) => b.count - a.count);
}

export function formatClusters(list: Cluster[], statusOf: (key: string) => string = () => ""): string {
  if (list.length === 0) return "  (no divergences)";
  return list
    .map((c) => {
      const f = c.fingerprint;
      const where = `${f.step} / ${f.piece} (${f.relation}, byte ${f.first_diff_byte}, ${f.port_len - f.legacy_len >= 0 ? "+" : ""}${f.port_len - f.legacy_len})`;
      const stratum = c.stratum.length ? c.stratum.join("+") : "-";
      return `  ${c.key}  ${String(c.count).padStart(3)} req ${(c.share * 100).toFixed(0).padStart(3)}%  ${where.padEnd(64)} stratum ${stratum.padEnd(22)} ${statusOf(c.key)}`;
    })
    .join("\n");
}
