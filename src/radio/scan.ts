// HT scan engine: steps a list of frequencies with the handheld (live tuning
// over the cable), the SDR, or both at once, and keeps per-frequency activity
// statistics across passes. Pure logic: measurement comes from callbacks, so
// it runs the same against the real radio, the SDR and the test emulator.

export type ScanSource = "radio" | "sdr" | "both";
export type ThresholdKind = "abs" | "floor";

export interface ScanPlan {
  name: string;
  source: ScanSource;
  /** Frequency list to visit, in Hz (from ranges or channels). */
  freqs: number[];
  /** Optional labels (channel names) by frequency. */
  labels?: Record<number, string>;
  stepHz: number;
  /** Channel bandwidth for the SDR level (Hz). */
  chBwHz: number;
  settleMs: number;
  samples: number;
  /** 0 = run until stopped. */
  passes: number;
  threshold: { kind: ThresholdKind; dbm: number; marginDb: number };
  /** Stay on a hit and re-measure it this many extra times (radio). */
  holdOnHit: number;
}

export interface Measurement {
  hz: number;
  radio?: number; // dBm
  sdr?: number; // dBm (calibrated) or dBFS
  t: number;
  tone?: string; // sub-audible tone the radio detected on a hit
}

/** One transmission heard on a frequency: from the first pass it was busy to the first pass it wasn't. */
export interface ActivityEvent {
  hz: number;
  label?: string;
  start: number;
  end: number | null; // null while still on air
  peak: number;
  tone?: string;
}

export interface FreqStat {
  hz: number;
  label?: string;
  passes: number;
  hits: number;
  peakRadio: number;
  peakSdr: number;
  lastRadio: number;
  lastSdr: number;
  meanLin: number; // linear mean of the detection level
  firstHit: number | null;
  lastHit: number | null;
  lat?: number;
  lon?: number;
  tone?: string;
  onAir: ActivityEvent | null;
}

export interface Signal {
  hz: number; // strongest frequency of the group
  lo: number;
  hi: number;
  label?: string;
  occupancy: number; // 0..1 of passes with a hit
  hits: number;
  passes: number;
  peakRadio: number;
  peakSdr: number;
  delta: number; // radio − SDR at the peak, NaN if either missing
  firstHit: number | null;
  lastHit: number | null;
  lat?: number;
  lon?: number;
  tone?: string;
  events: number; // transmissions heard
  airtimeMs: number; // total time on air over the test
}

export interface PassResult {
  pass: number;
  floorRadio: number;
  floorSdr: number;
  thresholdRadio: number;
  thresholdSdr: number;
  hits: number;
  ms: number;
}

const NAN = Number.NaN;
const lin = (db: number) => Math.pow(10, db / 10);

export function expandRange(loHz: number, hiHz: number, stepHz: number): number[] {
  if (!(stepHz > 0) || !(hiHz >= loHz)) return [];
  const n = Math.floor((hiHz - loHz) / stepHz + 1e-6);
  if (n > 20000) throw new RangeError(`That is ${n + 1} steps; use a larger step or a smaller range (max 20000)`);
  const out: number[] = [];
  for (let i = 0; i <= n; i++) out.push(Math.round(loHz + i * stepHz));
  return out;
}

/** Robust noise floor: the 20th percentile of the levels in one pass. */
export function noiseFloor(levels: number[]): number {
  const v = levels.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NAN;
  return v[Math.min(v.length - 1, Math.floor(v.length * 0.2))];
}

export function thresholdFor(plan: ScanPlan, floor: number): number {
  return plan.threshold.kind === "abs" ? plan.threshold.dbm : floor + plan.threshold.marginDb;
}

export class ScanStats {
  readonly by = new Map<number, FreqStat>();
  passes: PassResult[] = [];
  events: ActivityEvent[] = [];
  constructor(readonly plan: ScanPlan) {
    for (const hz of plan.freqs) this.by.set(hz, { hz, label: plan.labels?.[hz], passes: 0, hits: 0, peakRadio: NAN, peakSdr: NAN, lastRadio: NAN, lastSdr: NAN, meanLin: 0, firstHit: null, lastHit: null, onAir: null });
  }

  /** Ends every transmission still on air (at the end of a test). */
  closeOpen(t = Date.now()): void {
    for (const s of this.by.values()) if (s.onAir) { s.onAir.end = Math.max(s.onAir.start, s.lastHit ?? t); s.onAir = null; }
  }

  /** Transmissions per frequency (closed and on air). */
  eventsFor(hz: number): ActivityEvent[] {
    return this.events.filter((e) => e.hz === hz);
  }

  /**
   * Adds one complete pass. The radio level decides a hit when the radio is
   * scanning; the SDR level decides it in SDR-only mode. Returns the pass summary.
   */
  addPass(ms: Measurement[], tookMs: number, pos?: { lat: number; lon: number } | null): PassResult {
    const src = this.plan.source;
    const fr = noiseFloor(ms.map((m) => m.radio ?? NAN));
    const fs = noiseFloor(ms.map((m) => m.sdr ?? NAN));
    const tr = thresholdFor(this.plan, fr), ts = thresholdFor(this.plan, fs);
    let hits = 0;
    for (const m of ms) {
      const s = this.by.get(m.hz);
      if (!s) continue;
      s.passes++;
      if (m.radio !== undefined && Number.isFinite(m.radio)) { s.lastRadio = m.radio; if (!(s.peakRadio >= m.radio)) s.peakRadio = m.radio; }
      if (m.sdr !== undefined && Number.isFinite(m.sdr)) { s.lastSdr = m.sdr; if (!(s.peakSdr >= m.sdr)) s.peakSdr = m.sdr; }
      const lvl = src === "sdr" ? m.sdr : m.radio;
      const thr = src === "sdr" ? ts : tr;
      if (lvl === undefined || !Number.isFinite(lvl)) continue;
      s.meanLin += (lin(lvl) - s.meanLin) / s.passes;
      if (m.tone) s.tone = m.tone;
      if (lvl >= thr) {
        hits++;
        s.hits++;
        s.firstHit ??= m.t;
        s.lastHit = m.t;
        if (pos) { s.lat = pos.lat; s.lon = pos.lon; }
        if (!s.onAir) {
          s.onAir = { hz: s.hz, label: s.label, start: m.t, end: null, peak: lvl, tone: m.tone };
          this.events.push(s.onAir);
          if (this.events.length > 5000) this.events.splice(0, this.events.length - 5000);
        } else {
          if (lvl > s.onAir.peak) s.onAir.peak = lvl;
          if (m.tone) s.onAir.tone = m.tone;
        }
      } else if (s.onAir) {
        s.onAir.end = m.t;
        s.onAir = null;
      }
    }
    const r: PassResult = { pass: this.passes.length + 1, floorRadio: fr, floorSdr: fs, thresholdRadio: tr, thresholdSdr: ts, hits, ms: tookMs };
    this.passes.push(r);
    return r;
  }

  /** Active frequencies, adjacent steps merged into one signal (strongest step wins). */
  signals(minOccupancy = 0): Signal[] {
    const act = [...this.by.values()].filter((s) => s.hits > 0).sort((a, b) => a.hz - b.hz);
    const groups: FreqStat[][] = [];
    const gap = this.plan.stepHz * 1.5;
    for (const s of act) {
      const g = groups[groups.length - 1];
      if (g && s.hz - g[g.length - 1].hz <= gap && !s.label && !g[0].label) g.push(s);
      else groups.push([s]);
    }
    const key = this.plan.source === "sdr" ? "peakSdr" : "peakRadio";
    const out: Signal[] = groups.map((g) => {
      const best = g.reduce((a, b) => (b[key] > a[key] || !Number.isFinite(a[key]) ? b : a));
      const hits = Math.max(...g.map((s) => s.hits));
      const passes = Math.max(...g.map((s) => s.passes));
      const hzs = new Set(g.map((s) => s.hz));
      const ev = this.events.filter((e) => hzs.has(e.hz));
      const now = Date.now();
      const airtimeMs = ev.reduce((a, e) => a + Math.max(0, (e.end ?? now) - e.start), 0);
      return {
        hz: best.hz, lo: g[0].hz, hi: g[g.length - 1].hz, label: best.label,
        occupancy: passes ? hits / passes : 0, hits, passes,
        peakRadio: best.peakRadio, peakSdr: best.peakSdr,
        delta: Number.isFinite(best.peakRadio) && Number.isFinite(best.peakSdr) ? best.peakRadio - best.peakSdr : NAN,
        firstHit: Math.min(...g.map((s) => s.firstHit ?? Infinity)),
        lastHit: Math.max(...g.map((s) => s.lastHit ?? -Infinity)),
        lat: best.lat, lon: best.lon, tone: g.find((s) => s.tone)?.tone,
        events: ev.length, airtimeMs,
      };
    });
    return out.filter((s) => s.occupancy >= minOccupancy).sort((a, b) => b.occupancy - a.occupancy || (b[key] as number) - (a[key] as number));
  }

  /** Median radio − SDR difference over signals seen by both: the offset that turns SDR dBFS into radio-referenced dBm. */
  crossCal(): { offsetDb: number; n: number } | null {
    const d = this.signals().map((s) => s.delta).filter(Number.isFinite).sort((a, b) => a - b);
    if (d.length < 2) return null;
    return { offsetDb: d[Math.floor(d.length / 2)], n: d.length };
  }
}

export interface Measurers {
  /** Tune the radio and measure (dBm). */
  radio?: (hz: number) => Promise<number>;
  /** SDR level near hz over bw (dBm/dBFS), or NaN when it can't see it. */
  sdr?: (hz: number, bw: number) => number;
  /** Called before each radio pass (e.g. to fetch a fresh SDR sweep). */
  beforePass?: () => Promise<void>;
  fix?: () => { lat: number; lon: number } | null;
  /** Sub-audible tone on a hit (radio only). */
  tone?: (hz: number) => Promise<string | undefined>;
}

export interface ScanEvents {
  onStep?: (m: Measurement, i: number, n: number) => void;
  onPass?: (r: PassResult, stats: ScanStats) => void;
  onHit?: (m: Measurement) => void;
}

/** Runs a plan until it finishes or `signal` aborts. */
export async function runScan(plan: ScanPlan, meas: Measurers, ev: ScanEvents, signal: AbortSignal): Promise<ScanStats> {
  const stats = new ScanStats(plan);
  const useRadio = plan.source !== "sdr";
  const useSdr = plan.source !== "radio";
  if (useRadio && !meas.radio) throw new Error("Connect the radio (with the live-control firmware) to scan with it");
  if (useSdr && !meas.sdr) throw new Error("Start the SDR on SA to scan with it");
  let pass = 0;
  let floor = NAN;
  while (!signal.aborted && (plan.passes === 0 || pass < plan.passes)) {
    const t0 = Date.now();
    await meas.beforePass?.();
    const ms: Measurement[] = [];
    for (let i = 0; i < plan.freqs.length && !signal.aborted; i++) {
      const hz = plan.freqs[i];
      const m: Measurement = { hz, t: Date.now() };
      if (useRadio) m.radio = await meas.radio!(hz);
      if (useSdr) m.sdr = meas.sdr!(hz, plan.chBwHz);
      const lvl = plan.source === "sdr" ? m.sdr : m.radio;
      const thr = thresholdFor(plan, Number.isFinite(floor) ? floor : -200);
      if (lvl !== undefined && Number.isFinite(lvl) && lvl >= thr && (plan.threshold.kind === "abs" || Number.isFinite(floor))) {
        ev.onHit?.(m);
        for (let k = 0; useRadio && k < plan.holdOnHit && !signal.aborted; k++) {
          const v = await meas.radio!(hz);
          if (v > (m.radio ?? -Infinity)) m.radio = v;
        }
        if (useRadio && meas.tone) m.tone = await meas.tone(hz).catch(() => undefined);
      }
      ms.push(m);
      ev.onStep?.(m, i, plan.freqs.length);
    }
    if (signal.aborted && ms.length < plan.freqs.length) break; // don't count a partial pass
    const r = stats.addPass(ms, Date.now() - t0, meas.fix?.() ?? null);
    floor = plan.source === "sdr" ? r.floorSdr : r.floorRadio;
    pass++;
    ev.onPass?.(r, stats);
  }
  stats.closeOpen();
  return stats;
}

// ── exports ───────────────────────────────────────────────────

const csvCell = (v: unknown) => {
  const s = v === undefined || v === null || (typeof v === "number" && !Number.isFinite(v)) ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const iso = (t: number | null) => (t && Number.isFinite(t) ? new Date(t).toISOString() : "");

export function signalsCsv(stats: ScanStats, meta: Record<string, string | number>): string {
  const head = Object.entries(meta).map(([k, v]) => `# ${k}: ${v}`);
  const rows = [["freq_mhz", "lo_mhz", "hi_mhz", "label", "occupancy_pct", "hits", "passes", "transmissions", "airtime_s", "tone", "peak_radio_dbm", "peak_sdr", "radio_minus_sdr_db", "first_hit", "last_hit", "lat", "lon"].join(",")];
  for (const s of stats.signals()) {
    rows.push([(s.hz / 1e6).toFixed(5), (s.lo / 1e6).toFixed(5), (s.hi / 1e6).toFixed(5), s.label, (s.occupancy * 100).toFixed(1), s.hits, s.passes, s.events, (s.airtimeMs / 1000).toFixed(1), s.tone,
      s.peakRadio.toFixed?.(1), s.peakSdr.toFixed?.(1), s.delta.toFixed?.(1), iso(s.firstHit), iso(s.lastHit), s.lat?.toFixed(6), s.lon?.toFixed(6)].map(csvCell).join(","));
  }
  return [...head, ...rows].join("\n") + "\n";
}

export function stepsCsv(stats: ScanStats): string {
  const rows = ["freq_mhz,label,passes,hits,peak_radio_dbm,last_radio_dbm,peak_sdr,last_sdr,mean_db"];
  for (const s of stats.by.values())
    rows.push([(s.hz / 1e6).toFixed(5), s.label, s.passes, s.hits, s.peakRadio.toFixed(1), s.lastRadio.toFixed(1), s.peakSdr.toFixed(1), s.lastSdr.toFixed(1), s.meanLin > 0 ? (10 * Math.log10(s.meanLin)).toFixed(1) : ""].map(csvCell).join(","));
  return rows.join("\n") + "\n";
}

/** Airband (108–137 MHz) is AM; everything else FM. */
export function modeFor(hz: number, chBwHz: number): "AM" | "NFM" | "FM" {
  if (hz >= 108e6 && hz < 137e6) return "AM";
  return chBwHz <= 12500 ? "NFM" : "FM";
}

/** CHIRP generic CSV (File → Import), receive-only entries. */
export function chirpCsv(signals: Signal[], chBwHz: number, stepHz: number, start = 1): string {
  const rows = ["Location,Name,Frequency,Duplex,Offset,Tone,rToneFreq,cToneFreq,DtcsCode,DtcsPolarity,RxDtcsCode,CrossMode,Mode,TStep,Skip,Power,Comment,URCALL,RPT1CALL,RPT2CALL,DVCODE"];
  signals.forEach((s, i) => {
    const name = (s.label || `S${(s.hz / 1e6).toFixed(3)}`).slice(0, 10);
    rows.push([start + i, name, (s.hz / 1e6).toFixed(6), "off", "0.000000", "", "88.5", "88.5", "023", "NN", "023", "Tone->Tone", modeFor(s.hz, chBwHz), (stepHz / 1000).toFixed(2), "", "1.0W", `webRx HT scan ${(s.occupancy * 100).toFixed(0)}% busy`, "", "", "", ""].map(csvCell).join(","));
  });
  return rows.join("\n") + "\n";
}

// ── presets ───────────────────────────────────────────────────

export interface RangePreset { id: string; label: string; loMHz: number; hiMHz: number; stepKHz: number; bwKHz: number; note?: string }
export const RANGE_PRESETS: RangePreset[] = [
  { id: "2m", label: "2 m amateur", loMHz: 144, hiMHz: 146, stepKHz: 12.5, bwKHz: 12.5 },
  { id: "70cm", label: "70 cm amateur", loMHz: 430, hiMHz: 440, stepKHz: 12.5, bwKHz: 12.5 },
  { id: "vhf-lm", label: "VHF land mobile (ICASA talkback)", loMHz: 138, hiMHz: 156, stepKHz: 12.5, bwKHz: 12.5, note: "138–140.5 / 141.5–144 / 146–148.95 / 153.05–156" },
  { id: "vhf-hi", label: "VHF high 156–174", loMHz: 156, hiMHz: 174, stepKHz: 12.5, bwKHz: 12.5 },
  { id: "marine", label: "Marine VHF", loMHz: 156, hiMHz: 162.05, stepKHz: 25, bwKHz: 25 },
  { id: "air", label: "Airband (AM)", loMHz: 118, hiMHz: 137, stepKHz: 25, bwKHz: 8.33, note: "AM; the RSSI is measured before demodulation" },
  { id: "uhf-lm", label: "UHF land mobile 400–470", loMHz: 400, hiMHz: 470, stepKHz: 12.5, bwKHz: 12.5 },
  { id: "pmr446", label: "PMR446 (licence-exempt)", loMHz: 446.00625, hiMHz: 446.19375, stepKHz: 12.5, bwKHz: 12.5 },
  { id: "ism433", label: "ISM 433 (LPD)", loMHz: 433.075, hiMHz: 434.775, stepKHz: 25, bwKHz: 25 },
  { id: "noaa", label: "NOAA APT 137", loMHz: 137, hiMHz: 138, stepKHz: 25, bwKHz: 40 },
];

// ── SDR sweep collector ───────────────────────────────────────

export interface Slice { startHz: number; binHz: number; db: Float32Array | number[] }

/**
 * Turns SDR sweep slices into a level per scan frequency: the strongest bin
 * within ±bw/2, kept as the maximum since the last reset().
 */
export class SweepCollector {
  private max: Float64Array;
  private seen: Uint8Array;
  private sorted: number[];
  constructor(freqs: number[], readonly bwHz: number) {
    this.sorted = [...freqs].sort((a, b) => a - b);
    this.max = new Float64Array(this.sorted.length).fill(-Infinity);
    this.seen = new Uint8Array(this.sorted.length);
  }
  private lower(hz: number): number {
    let lo = 0, hi = this.sorted.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.sorted[m] < hz) lo = m + 1; else hi = m; }
    return lo;
  }
  add(s: Slice): void {
    const n = s.db.length;
    if (!n) return;
    const end = s.startHz + n * s.binHz;
    const half = this.bwHz / 2;
    for (let i = this.lower(s.startHz + half); i < this.sorted.length && this.sorted[i] <= end - half; i++) {
      const f = this.sorted[i];
      const k0 = Math.max(0, Math.floor((f - half - s.startHz) / s.binHz));
      const k1 = Math.min(n - 1, Math.ceil((f + half - s.startHz) / s.binHz));
      let m = -Infinity;
      for (let k = k0; k <= k1; k++) if (s.db[k] > m) m = s.db[k];
      if (m > this.max[i]) this.max[i] = m;
      this.seen[i] = 1;
    }
  }
  level(hz: number): number {
    const i = this.lower(hz);
    return this.sorted[i] === hz && this.seen[i] ? this.max[i] : Number.NaN;
  }
  /** Share of scan frequencies that have been measured since reset(). */
  coverage(): number {
    let c = 0;
    for (let i = 0; i < this.seen.length; i++) c += this.seen[i];
    return this.seen.length ? c / this.seen.length : 0;
  }
  reset(): void {
    this.max.fill(-Infinity);
    this.seen.fill(0);
  }
}

/** Merges frequencies into SDR sweep ranges (MHz) with a margin. */
export function sweepRanges(freqs: number[], marginHz: number): [number, number][] {
  const v = [...freqs].sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (const f of v) {
    const lo = f - marginHz, hi = f + marginHz;
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 2e6) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out.map(([a, b]) => [a / 1e6, b / 1e6]);
}

/** Every transmission heard: start, end, duration, peak, tone. */
export function eventsCsv(stats: ScanStats): string {
  const rows = ["start,end,duration_s,freq_mhz,label,peak,tone,on_air"];
  for (const e of stats.events)
    rows.push([new Date(e.start).toISOString(), e.end ? new Date(e.end).toISOString() : "", e.end ? ((e.end - e.start) / 1000).toFixed(1) : "", (e.hz / 1e6).toFixed(5), e.label, e.peak.toFixed(1), e.tone, e.end ? 0 : 1].map(csvCell).join(","));
  return rows.join("\n") + "\n";
}

/**
 * Frequencies typed or pasted by the user. One entry per line or comma:
 * "145.5", "145.500 CALL", "145500000", "433.92 MHz LPD", "144-146" (range, uses stepHz),
 * "144-146/25" (range with its own step in kHz). Separate with new lines, ";" or ", " (comma + space;
 * "433,92" is read as a decimal comma). Values under 10 000 are MHz, larger ones Hz.
 */
export function parseFreqList(text: string, stepHz: number): { freqs: number[]; labels: Record<number, string>; errors: string[] } {
  const freqs: number[] = [], labels: Record<number, string> = {}, errors: string[] = [];
  const toHz = (s: string) => { const v = parseFloat(s.replace(",", ".")); return v < 10000 ? Math.round(v * 1e6) : Math.round(v); };
  for (const raw of text.split(/[\n;]+|,\s+/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const r = line.match(/^(\d+(?:[.,]\d+)?)\s*-\s*(\d+(?:[.,]\d+)?)(?:\s*\/\s*(\d+(?:[.,]\d+)?))?/);
    if (r) {
      const st = r[3] ? parseFloat(r[3].replace(",", ".")) * 1000 : stepHz;
      try { freqs.push(...expandRange(toHz(r[1]), toHz(r[2]), st)); } catch (e: any) { errors.push(`${line}: ${e.message}`); }
      continue;
    }
    const m = line.match(/^(\d+(?:[.,]\d+)?)\s*(?:mhz|MHz|Hz|hz)?\s*(.*)$/);
    if (!m) { errors.push(line); continue; }
    const hz = toHz(m[1]);
    if (!(hz >= 1e6 && hz <= 6e9)) { errors.push(`${line}: out of range`); continue; }
    freqs.push(hz);
    if (m[2]) labels[hz] = m[2].trim().slice(0, 16);
  }
  return { freqs: [...new Set(freqs)].sort((a, b) => a - b), labels, errors };
}
