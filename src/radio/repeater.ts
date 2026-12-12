// Repeater test ("kerchunk with proof"): listen before transmit, key the radio
// briefly on its current channel (repeater input = channel TX frequency), watch
// the repeater output with the SDR while transmitting, then read the radio's
// RSSI after unkeying to measure the repeater's hang time and any CTCSS it
// sends. One test transmits once; nothing transmits unless the caller says so.

import type { RadioStatus } from "./k5proto.js";

export interface RepeaterOpts {
  txMs: number; // key-down time (≤ 3000 here, the driver caps at 5000)
  lbtMs: number; // listen-before-transmit window
  listenMs: number; // how long to listen after unkey
  marginDb: number; // carrier = above the pre-TX floor by this much
  busyMarginDb: number; // channel busy = above floor by this much during LBT
}
export const REPEATER_DEFAULTS: RepeaterOpts = { txMs: 1000, lbtMs: 1500, listenMs: 4000, marginDb: 10, busyMarginDb: 10 };

export type Verdict = "answered" | "no-answer" | "busy" | "no-tx" | "simplex-reply" | "error";

export interface RepeaterResult {
  t: number;
  channel: number; // 0-based, ≥1024 = VFO
  name: string;
  rxHz: number; // repeater output (radio RX)
  txHz: number; // repeater input (radio TX)
  txTone: string;
  verdict: Verdict;
  note: string;
  floorDbm: number;
  lbtMaxDbm: number;
  tailMs: number; // carrier after unkey (repeater hang time)
  tailPeakDbm: number;
  toneHeard: string; // CTCSS heard on the output tail
  txStartMs: number | null; // key-down → radio in TX
  heldMs: number;
  sdrOutputRise: number; // SDR output level during TX minus before (dB), NaN if not watched
  sdrOutputLatencyMs: number; // key-down → output seen on the SDR
  sdrInputDb: number; // SDR level on the input during TX (own signal)
  sdrInputErrHz: number; // own TX frequency error seen by the SDR
  lat?: number;
  lon?: number;
  callsign: string;
  timeline: { ms: number; dbm: number }[]; // after unkey
}

export interface RepeaterIo {
  status(): Promise<RadioStatus>;
  /** Resolves when the radio will accept PTT (called before listening). */
  ready?(): Promise<void>;
  rssi(): Promise<number>; // dBm on the radio's current RX frequency
  keyFor(ms: number, tick: (elapsedMs: number, transmitting: boolean) => void, abort?: AbortSignal): Promise<{ txStartMs: number | null; heldMs: number }>;
  tone?(): Promise<{ kind: string; label?: string } | null>;
  /** SDR peak (level, frequency) within ±bw/2 of hz, or null if the SDR can't see it. */
  sdrPeak?(hz: number, bwHz: number): { db: number; hz: number } | null;
  fix?(): { lat: number; lon: number } | null;
  now?(): number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Length of the carrier tail: from unkey until the level stays below `thr` for `gapMs`. */
export function tailLength(tl: { ms: number; dbm: number }[], thr: number, gapMs = 300): { ms: number; peak: number } {
  let last = -1, peak = -Infinity, below = -1;
  for (const p of tl) {
    if (p.dbm >= thr) { last = p.ms; below = -1; if (p.dbm > peak) peak = p.dbm; }
    else {
      if (below < 0) below = p.ms;
      if (p.ms - below >= gapMs && last >= 0) break;
      if (last < 0 && p.ms > 400) break; // nothing in the first 400 ms: no tail
    }
  }
  return { ms: last < 0 ? 0 : last, peak: Number.isFinite(peak) ? peak : NaN };
}

export async function testRepeater(io: RepeaterIo, o: RepeaterOpts, meta: { name: string; callsign: string }, abort?: AbortSignal): Promise<RepeaterResult> {
  const st = await io.status();
  const r: RepeaterResult = {
    t: Date.now(), channel: st.channel, name: meta.name, rxHz: st.rxHz, txHz: st.txHz, txTone: st.txTone, verdict: "error", note: "",
    floorDbm: NaN, lbtMaxDbm: NaN, tailMs: 0, tailPeakDbm: NaN, toneHeard: "", txStartMs: null, heldMs: 0,
    sdrOutputRise: NaN, sdrOutputLatencyMs: NaN, sdrInputDb: NaN, sdrInputErrHz: NaN, callsign: meta.callsign, timeline: [],
  };
  const pos = io.fix?.();
  if (pos) { r.lat = pos.lat; r.lon = pos.lon; }
  if (st.transmitting) { r.note = "The radio is already transmitting"; return r; }
  const simplex = Math.abs(st.txHz - st.rxHz) < 1000;

  await io.ready?.();

  // 1. listen before transmit
  const lbt: number[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < o.lbtMs && !abort?.aborted) { lbt.push(await io.rssi()); await sleep(40); }
  if (abort?.aborted) { r.note = "Stopped"; return r; }
  // the floor is the quiet part of the window; busy = anything well above it, or the squelch open
  const sorted = [...lbt].sort((a, b) => a - b);
  r.floorDbm = sorted[Math.floor(sorted.length * 0.2)] ?? NaN;
  r.lbtMaxDbm = sorted[sorted.length - 1] ?? NaN;
  const st2 = await io.status();
  if (r.lbtMaxDbm >= r.floorDbm + o.busyMarginDb || st2.squelchOpen) {
    r.verdict = "busy";
    r.note = `Channel in use (${r.lbtMaxDbm.toFixed(0)} dBm heard), not transmitting`;
    return r;
  }
  // SDR baseline on the output and input before keying
  const bw = 12.5e3;
  const outBefore = io.sdrPeak?.(st.rxHz, bw)?.db ?? NaN;

  // 2. key up, watching the output (and our own input) on the SDR
  const outDuring: { ms: number; db: number }[] = [];
  const inDuring: { db: number; hz: number }[] = [];
  let key: { txStartMs: number | null; heldMs: number };
  try {
    key = await io.keyFor(o.txMs, (el, tx) => {
      if (!tx || !io.sdrPeak) return;
      if (!simplex) { const p = io.sdrPeak(st.rxHz, bw); if (p) outDuring.push({ ms: el, db: p.db }); }
      const q = io.sdrPeak(st.txHz, bw);
      if (q) inDuring.push(q);
    }, abort);
  } catch (e: any) {
    r.verdict = "no-tx";
    r.note = e?.message || String(e);
    return r;
  }
  r.txStartMs = key.txStartMs;
  r.heldMs = key.heldMs;
  if (key.txStartMs === null) { r.verdict = "no-tx"; r.note = "The radio never went into transmit"; return r; }

  // 3. listen to the output after unkey
  const u0 = Date.now();
  let tone = "";
  while (Date.now() - u0 < o.listenMs && !abort?.aborted) {
    const d = await io.rssi();
    r.timeline.push({ ms: Date.now() - u0, dbm: d });
    if (!tone && io.tone && d >= r.floorDbm + o.marginDb) {
      const t = await io.tone().catch(() => null);
      if (t?.kind === "ctcss" && t.label) tone = t.label;
      else if (t?.kind === "dcs") tone = "DCS";
    }
    await sleep(25);
  }
  r.toneHeard = tone;
  const thr = r.floorDbm + o.marginDb;
  const tail = tailLength(r.timeline, thr);
  r.tailMs = tail.ms;
  r.tailPeakDbm = tail.peak;

  // SDR evidence
  if (outDuring.length && Number.isFinite(outBefore)) {
    const best = Math.max(...outDuring.map((p) => p.db));
    r.sdrOutputRise = best - outBefore;
    const first = outDuring.find((p) => p.db >= outBefore + o.marginDb);
    if (first) r.sdrOutputLatencyMs = first.ms - (key.txStartMs ?? 0);
  }
  if (inDuring.length) {
    const best = inDuring.reduce((a, b) => (b.db > a.db ? b : a));
    r.sdrInputDb = best.db;
    r.sdrInputErrHz = best.hz - st.txHz;
  }

  const sdrSaw = r.sdrOutputRise >= o.marginDb;
  if (simplex) {
    r.verdict = tail.ms >= 150 ? "simplex-reply" : "no-answer";
    r.note = tail.ms >= 150 ? `Simplex: a signal followed your transmission (${(tail.ms / 1000).toFixed(1)} s) — an echo/parrot or another station` : "Simplex channel: nothing heard after your transmission";
  } else if (tail.ms >= 150 || sdrSaw) {
    r.verdict = "answered";
    const parts = [];
    if (tail.ms >= 150) parts.push(`hang ${(tail.ms / 1000).toFixed(1)} s at ${tail.peak.toFixed(0)} dBm`);
    if (sdrSaw) parts.push(`SDR saw the output rise ${r.sdrOutputRise.toFixed(0)} dB${Number.isFinite(r.sdrOutputLatencyMs) ? ` after ${Math.max(0, r.sdrOutputLatencyMs).toFixed(0)} ms` : ""}`);
    if (tone) parts.push(`output tone ${tone}`);
    r.note = "Repeater answered: " + parts.join(", ");
  } else {
    r.verdict = "no-answer";
    r.note = `No carrier on ${(st.rxHz / 1e6).toFixed(4)} MHz after keying ${(st.txHz / 1e6).toFixed(4)} MHz${st.txTone ? ` with ${st.txTone}` : " without a tone"}` +
      (st.txTone ? "" : " — many repeaters need a CTCSS tone");
  }
  return r;
}

const cell = (v: unknown) => {
  const s = v === undefined || v === null || (typeof v === "number" && !Number.isFinite(v)) ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Transmission log for the licence record: every key-up, its frequency and duration. */
export function repeaterCsv(rows: RepeaterResult[]): string {
  const head = "time,callsign,channel,name,output_mhz,input_mhz,tx_tone,verdict,hang_s,tail_peak_dbm,tone_heard,floor_dbm,tx_held_s,sdr_output_rise_db,sdr_latency_ms,sdr_input_db,tx_freq_error_hz,lat,lon,note";
  return [head, ...rows.map((r) => [new Date(r.t).toISOString(), r.callsign, r.channel < 1024 ? r.channel + 1 : "VFO", r.name, (r.rxHz / 1e6).toFixed(5), (r.txHz / 1e6).toFixed(5), r.txTone,
    r.verdict, (r.tailMs / 1000).toFixed(2), r.tailPeakDbm.toFixed?.(1), r.toneHeard, r.floorDbm.toFixed?.(1), r.verdict === "busy" ? 0 : (r.heldMs / 1000).toFixed(2), r.sdrOutputRise.toFixed?.(1),
    r.sdrOutputLatencyMs.toFixed?.(0), r.sdrInputDb.toFixed?.(1), r.sdrInputErrHz.toFixed?.(0), r.lat?.toFixed(6), r.lon?.toFixed(6), r.note].map(cell).join(","))].join("\n") + "\n";
}
