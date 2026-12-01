// Step-by-step comparison and the text-free fingerprint of a divergence.
import { createHash } from "node:crypto";
import type { Step } from "./impls.ts";

const encoder = new TextEncoder();

export type Relation = "same_len" | "port_shorter" | "port_longer" | "missing_piece" | "extra_piece" | "label_mismatch" | "crash";

/** Where the two outputs first differ. Holds the full text: never persist it. */
export interface Divergence {
  step: string;
  label: string;
  pieceIndex: number;
  pieceCount: number;
  legacyText: string | null;
  portText: string | null;
  relation: Relation;
  legacyLen: number;
  portLen: number;
  firstDiffByte: number;
}

/** What production records about a divergence: shape only, never text. */
export interface Fingerprint {
  key: string;
  step: string;
  piece: string;
  piece_index: number;
  pieces: number;
  relation: Relation;
  legacy_len: number;
  port_len: number;
  first_diff_byte: number;
  text: null;
}

function firstDiff(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return n;
}

export function crashDivergence(step: string, message: string): Divergence {
  return {
    step,
    label: "<crash>",
    pieceIndex: 0,
    pieceCount: 0,
    legacyText: null,
    portText: message,
    relation: "crash",
    legacyLen: -1,
    portLen: -1,
    firstDiffByte: -1,
  };
}

export function firstDivergence(legacy: Step[], port: Step[]): Divergence | null {
  const steps = Math.max(legacy.length, port.length);
  for (let s = 0; s < steps; s++) {
    const l = legacy[s];
    const p = port[s];
    const step = l?.step ?? p!.step;
    const lp = l?.step === step ? l.pieces : [];
    const pp = p?.step === step ? p.pieces : [];
    const count = Math.max(lp.length, pp.length);
    for (let i = 0; i < count; i++) {
      // A hole in either list (an undefined piece; the port writes null) matches a hole.
      const a = lp[i] ?? undefined;
      const b = pp[i] ?? undefined;
      if (!a && !b) continue;
      if (a && b && a.label === b.label && a.text === b.text) continue;
      const la = a ? encoder.encode(a.text) : new Uint8Array();
      const lb = b ? encoder.encode(b.text) : new Uint8Array();
      const relation: Relation = !b
        ? "missing_piece"
        : !a
          ? "extra_piece"
          : a.label !== b.label
            ? "label_mismatch"
            : la.length === lb.length
              ? "same_len"
              : lb.length < la.length
                ? "port_shorter"
                : "port_longer";
      return {
        step,
        label: (a ?? b)!.label,
        pieceIndex: i + 1,
        pieceCount: lp.length,
        legacyText: a?.text ?? null,
        portText: b?.text ?? null,
        relation,
        legacyLen: a ? la.length : -1,
        portLen: b ? lb.length : -1,
        firstDiffByte: a && b ? firstDiff(la, lb) : 0,
      };
    }
  }
  return null;
}

/**
 * The article's fingerprint: where the difference begins (step, piece, first
 * differing byte) and the length difference. One bug tends to leave the same
 * key on every request it hits; one bug can also leave several keys, when
 * what it breaks sits at different offsets.
 */
export function fingerprintKey(step: string, label: string, firstDiffByte: number, lengthDelta: number): string {
  return createHash("sha256").update(`${step}|${label}|${firstDiffByte}|${lengthDelta}`).digest("hex").slice(0, 10);
}

export function fingerprint(d: Divergence): Fingerprint {
  return {
    key: fingerprintKey(d.step, d.label, d.firstDiffByte, d.portLen - d.legacyLen),
    step: d.step,
    piece: d.label,
    piece_index: d.pieceIndex,
    pieces: d.pieceCount,
    relation: d.relation,
    legacy_len: d.legacyLen,
    port_len: d.portLen,
    first_diff_byte: d.firstDiffByte,
    text: null,
  };
}

/** Coarser than the key: step, piece and how the lengths relate. A repro "differs the same way" when its family matches. */
export function family(f: Pick<Fingerprint, "step" | "piece" | "relation">): string {
  return `${f.step} / ${f.piece} / ${f.relation}`;
}
