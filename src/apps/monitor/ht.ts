// HT · Handheld radio tab: connects a Quansheng UV-K5 family radio (UV-K58,
// V3/PY32F071) over Web Serial, shows its channels and live signal level, and
// runs scan tests with the radio, the SDR or both side by side. Found signals
// can be listened to on the SDR, tuned on the radio, exported (CSV, CHIRP) or
// stored in empty radio channels as receive-only memories.

import { K5Radio, serialSupported, type Caps } from "../../radio/k5link.js";
import { BAND_NAMES, MODS, radioCanReceive, fmtMHz, type Channel, type RadioStatus } from "../../radio/k5proto.js";
import {
  RANGE_PRESETS, ScanStats, SweepCollector, chirpCsv, eventsCsv, expandRange, modeFor, parseFreqList, runScan, signalsCsv, stepsCsv, sweepRanges,
  type Measurement, type PassResult, type ScanPlan, type ScanSource, type Signal, type Slice,
} from "../../radio/scan.js";
import { REPEATER_DEFAULTS, repeaterCsv, testRepeater, type RepeaterResult } from "../../radio/repeater.js";

export interface HtHost {
  /** "none" when no SDR is connected. */
  sdrKind(): "none" | "rtlsdr" | "hackrf" | "remote";
  sdrRunning(): boolean;
  /** Current SA span [lo, hi] in Hz while the SDR is running. */
  sdrSpan(): [number, number] | null;
  /** Strongest bin of the live spectrum within ±bw/2 of hz (NaN outside the span). */
  sdrPeak(hz: number, bwHz: number): number;
  /** Strongest bin and its frequency within ±bw/2 of hz, or null outside the live span. */
  sdrPeakAt(hz: number, bwHz: number): { db: number; hz: number } | null;
  sdrUnits(): string;
  startSweep(ranges: [number, number][], onSlice: (s: Slice) => void, fftSize?: number, opts?: { dwellMs?: number; onUnit?: (hz: number) => void }): Promise<number | void>;
  stopSweep(): Promise<void>;
  /** Tune the SDR receiver to hz (AM for airband) and show SA. */
  listen(hz: number, am: boolean): void;
  fix(): { lat: number; lon: number } | null;
  log(msg: string, kind?: "ok" | "warn" | "err"): void;
}

type Target = "range" | "list" | "channels" | "signals";
interface Setup {
  name: string;
  source: ScanSource;
  target: Target;
  preset: string;
  loMHz: number;
  hiMHz: number;
  stepKHz: number;
  bwKHz: number;
  settleMs: number;
  samples: number;
  holdOnHit: number;
  passes: number;
  thrKind: "abs" | "floor";
  thrDbm: number;
  marginDb: number;
  minBusyPct: number;
  chCount: number;
  scanlistOnly: number; // 0 = all
  listText: string;
  readTone: boolean;
  // repeater test
  callsign: string;
  rptTxMs: number;
  rptLbtMs: number;
  rptListenS: number;
  rptGapS: number;
  rptMarginDb: number;
}

const SET_KEY = "webrx.ht.setup.v1";
const PROF_KEY = "webrx.ht.profiles.v1";
const RES_KEY = "webrx.ht.last.v1";
const CH_KEY = "webrx.ht.channels.v1";
const RPT_KEY = "webrx.ht.repeater.v1";

const DEFAULTS: Setup = {
  name: "Test 1", source: "radio", target: "range", preset: "2m", loMHz: 144, hiMHz: 146, stepKHz: 12.5, bwKHz: 12.5,
  settleMs: 15, samples: 2, holdOnHit: 2, passes: 0, thrKind: "floor", thrDbm: -110, marginDb: 10, minBusyPct: 0, chCount: 200, scanlistOnly: 0,
  listText: "145.500 Calling\n145.725\n438.650 UHF rpt\n# ranges too: 446.00625-446.19375/12.5", readTone: true,
  callsign: "", rptTxMs: 1000, rptLbtMs: 1500, rptListenS: 4, rptGapS: 10, rptMarginDb: 10,
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const num = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const ago = (t: number | null) => {
  if (!t || !Number.isFinite(t)) return "—";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : new Date(t).toLocaleTimeString();
};
function load<T>(k: string, d: T): T {
  try { const v = JSON.parse(localStorage.getItem(k) || "null"); return v ? { ...d, ...v } : d; } catch { return d; }
}
function save(k: string, v: unknown) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
}
function download(name: string, text: string, type = "text/csv") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "").replace(/^(\d{8})/, "$1_");

let host: HtHost;
let radio: K5Radio | null = null;
let channels: Channel[] = [];
let setup: Setup = { ...DEFAULTS };
let stats: ScanStats | null = null;
let lastSignals: Signal[] = [];
let abort: AbortController | null = null;
let watchT = 0;
let liveLevel = Number.NaN;
let liveHz = 0;
let stepTimes: number[] = [];
const selected = new Set<number>();
let rptResults: RepeaterResult[] = [];
let rptAbort: AbortController | null = null;
let txAgreed = false;

// ═══ markup ═══

function render(pane: HTMLElement) {
  pane.innerHTML = `
  <h2 class="pane-title">HT · Handheld radio</h2>
  <section class="card htcard" id="htConnCard">
    <h2>Radio</h2>
    <div class="connstat"><span class="dot" id="htDot"></span><b id="htStatus">Not connected</b></div>
    <table class="ro-table" id="htInfo"></table>
    <div class="btns">
      <button class="btn primary" id="htConnect" type="button">Connect radio</button>
      <button class="btn ghost" id="htDisconnect" type="button" hidden>Disconnect</button>
      <button class="btn ghost" id="htReadCh" type="button" disabled>Read channels</button>
    </div>
    <div class="grid2"><div class="field"><label for="htChN">Channel slots to read</label><input id="htChN" type="number" min="1" max="1024" step="1" inputmode="numeric" /></div></div>
    <p class="hint" id="htSupport"></p>
    <details class="htdetails"><summary>Before a scan test</summary>
      <ul class="hint htlist">
        <li>Cable: the 2-pin Kenwood plug pushed fully in, or the radio's USB-C port. Close CHIRP, UV Studio and any other program using the port.</li>
        <li>On the radio: <b>Dual Watch off</b>, <b>Battery Save off</b>, not scanning and not in the Spectrum screen. These retune or sleep the receiver and would spoil the scan.</li>
        <li>Live scanning needs a firmware that answers RSSI and register commands over the cable (the <b>F4HWN WebRx</b> build: Fusion plus <code>ENABLE_EXTRA_UART_CMD</code> and <code>ENABLE_UART_RW_BK_REGS</code>). Stock Fusion still reads and stores channels, and the SDR can scan them.</li>
        <li>Scans only receive. Channels added from a scan are stored TX-locked.</li>
      </ul>
    </details>
  </section>

  <section class="card htcard" id="htLiveCard" hidden>
    <h2>Live</h2>
    <div class="levels">
      <div class="meter" aria-label="Radio signal level"><div class="fill" id="htMeterFill"></div><div class="num"><span id="htMeterNum">—</span><small>dBm</small></div></div>
      <div class="stats">
        <div class="stat"><small>RADIO FREQ</small><b id="htLiveHz">—</b></div>
        <div class="stat"><small>NOISE / GLITCH</small><b id="htLiveNoise">—</b></div>
        <div class="stat"><small>SDR HERE</small><b id="htLiveSdr">—</b></div>
      </div>
    </div>
    <div class="grid2">
      <div class="field"><label for="htTuneIn">Tune radio to (MHz)</label><input id="htTuneIn" type="number" step="0.00125" inputmode="decimal" placeholder="145.500" /></div>
      <div class="btns"><button class="btn ghost small" id="htTuneBtn" type="button">Tune</button><button class="btn ghost small" id="htWatch" type="button" aria-pressed="false">Watch level</button><button class="btn ghost small" id="htRestore" type="button">Give back to radio</button></div>
    </div>
  </section>

  <section class="card htcard">
    <h2>Scan test</h2>
    <div class="grid2">
      <div class="field"><label for="htName">Test name</label><input id="htName" /></div>
      <div class="field"><label for="htSource">Measure with</label><select id="htSource">
        <option value="radio">Radio (UV-K58)</option><option value="sdr">SDR</option><option value="both">Both (radio decides, SDR compares)</option></select></div>
      <div class="field"><label for="htTarget">What to scan</label><select id="htTarget">
        <option value="range">Frequency range</option><option value="list">Any frequencies (type or paste)</option><option value="channels">Radio memory channels</option><option value="signals">Signals found last time</option></select></div>
      <div class="field" data-t="range"><label for="htPreset">Preset</label><select id="htPreset"><option value="">Custom</option>${RANGE_PRESETS.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join("")}</select></div>
      <div class="field" data-t="range"><label for="htLo">Start (MHz)</label><input id="htLo" type="number" step="0.001" inputmode="decimal" /></div>
      <div class="field" data-t="range"><label for="htHi">Stop (MHz)</label><input id="htHi" type="number" step="0.001" inputmode="decimal" /></div>
      <div class="field" data-t="range"><label for="htStep">Step (kHz)</label><select id="htStep">${[2.5, 5, 6.25, 8.33, 10, 12.5, 20, 25, 50, 100].map((s) => `<option value="${s}">${s}</option>`).join("")}</select></div>
      <div class="field htwide" data-t="list"><label for="htList">Frequencies — one per line: <code>145.5</code>, <code>145.500 Name</code>, <code>144-146</code>, <code>446.00625-446.19375/12.5</code>. One frequency = watch it continuously.</label><textarea id="htList" rows="5" spellcheck="false"></textarea></div>
      <div class="field" data-t="channels"><label for="htScanlist">Scan list</label><select id="htScanlist"><option value="0">All channels read</option>${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `<option value="${n}">List ${n}</option>`).join("")}</select></div>
      <div class="field"><label for="htBw">Channel bandwidth (kHz)</label><select id="htBw">${[6.25, 8.33, 12.5, 25, 40, 200].map((s) => `<option value="${s}">${s}</option>`).join("")}</select></div>
      <div class="field"><label for="htThrKind">Busy when</label><select id="htThrKind"><option value="floor">Above noise floor by…</option><option value="abs">Above a fixed level</option></select></div>
      <div class="field" id="htThrMarginF"><label for="htMargin">Margin (dB)</label><input id="htMargin" type="number" step="1" inputmode="decimal" /></div>
      <div class="field" id="htThrAbsF"><label for="htThr">Level (dBm)</label><input id="htThr" type="number" step="1" inputmode="decimal" /></div>
      <div class="field"><label for="htPasses">Passes (0 = until stopped)</label><input id="htPasses" type="number" min="0" step="1" inputmode="numeric" /></div>
      <div class="field" data-s="radio"><label for="htSettle">Settle per step (ms)</label><input id="htSettle" type="number" min="0" step="1" inputmode="numeric" /></div>
      <div class="field" data-s="radio"><label for="htSamples">RSSI reads per step</label><input id="htSamples" type="number" min="1" max="20" step="1" inputmode="numeric" /></div>
      <div class="field" data-s="radio"><label for="htHold">Extra reads on a hit</label><input id="htHold" type="number" min="0" max="20" step="1" inputmode="numeric" /></div>
      <label class="check" data-s="radio"><input type="checkbox" id="htTone" /> Read the sub-audible tone (CTCSS) of busy channels</label>
    </div>
    <p class="hint" id="htPlanInfo"></p>
    <div class="btns">
      <button class="btn go" id="htStart" type="button">Start test</button>
      <button class="btn stop" id="htStop" type="button" hidden>Stop</button>
      <button class="btn ghost" id="htProfSave" type="button">Save setup</button>
    </div>
    <div class="grid2"><div class="field"><label for="htProfiles">Saved setups</label><select id="htProfiles"></select></div>
      <div class="btns"><button class="btn ghost small" id="htProfLoad" type="button">Load</button><button class="btn ghost small" id="htProfDel" type="button">Delete</button></div></div>
  </section>

  <section class="card htcard">
    <h2>Run</h2>
    <div class="htprog"><div id="htProgFill"></div></div>
    <p class="hint" id="htRunInfo" aria-live="polite">Not running.</p>
    <canvas id="htCanvas" class="htcanvas" height="180" aria-label="Level per frequency: bars are the last pass, line is the peak hold, dashed line the busy threshold"></canvas>
  </section>

  <section class="card htcard">
    <h2>Active signals <small id="htSigCount"></small></h2>
    <div class="grid2"><div class="field"><label for="htMinBusy">Show busy ≥ (%)</label><input id="htMinBusy" type="number" min="0" max="100" step="1" inputmode="numeric" /></div><p class="hint" id="htCrossCal"></p></div>
    <div class="httable"><table class="sigtable" id="htSigTable"></table></div>
    <div class="btns">
      <button class="btn ghost small" id="htCsv" type="button">⬇ Signals CSV</button>
      <button class="btn ghost small" id="htCsvSteps" type="button">⬇ All steps CSV</button>
      <button class="btn ghost small" id="htChirp" type="button">⬇ CHIRP CSV</button>
      <button class="btn ghost small" id="htStore" type="button">Store selected in radio</button>
      <button class="btn ghost small" id="htSelAll" type="button">Select all</button>
      <button class="btn ghost small" id="htClear" type="button">Clear results</button>
    </div>
  </section>

  <section class="card htcard">
    <h2>Activity log <small id="htEvCount"></small></h2>
    <p class="hint">Each transmission heard during the test: when it started, how long it lasted, how strong it was. Busy channels with several short transmissions are in active use.</p>
    <div class="httable"><table class="sigtable" id="htEvTable"></table></div>
    <div class="btns"><button class="btn ghost small" id="htEvCsv" type="button">⬇ Activity CSV</button></div>
  </section>

  <section class="card htcard" id="htRptCard" hidden>
    <h2>Repeater test <small>transmits</small></h2>
    <p class="hint">Confirms a repeater is alive: the radio listens first and won't key up on a busy channel, then transmits briefly on the channel's input (with the channel's tone), unkeys and listens for the repeater's hang time and tone on the output. With the SDR running on SA, it also watches the output <i>while</i> you transmit, and measures your own transmit frequency error.</p>
    <div class="grid2">
      <div class="field"><label for="htCall">Your callsign (logged with every transmission)</label><input id="htCall" autocomplete="off" placeholder="ZS1…" /></div>
      <div class="field"><label for="htRptCh">Channel</label><select id="htRptCh"></select></div>
      <div class="field"><label for="htRptTx">Key-up time (ms)</label><input id="htRptTx" type="number" min="300" max="3000" step="100" inputmode="numeric" /></div>
      <div class="field"><label for="htRptLbt">Listen first (ms)</label><input id="htRptLbt" type="number" min="500" max="10000" step="100" inputmode="numeric" /></div>
      <div class="field"><label for="htRptListen">Listen after (s)</label><input id="htRptListen" type="number" min="1" max="15" step="0.5" inputmode="decimal" /></div>
      <div class="field"><label for="htRptGap">Pause between channels (s)</label><input id="htRptGap" type="number" min="5" max="600" step="1" inputmode="numeric" /></div>
      <div class="field"><label for="htRptMargin">Carrier above floor (dB)</label><input id="htRptMargin" type="number" min="3" max="40" step="1" inputmode="numeric" /></div>
      <label class="check"><input type="checkbox" id="htLicence" /> I'm licensed to transmit on these channels, and I'll identify as my licence requires</label>
    </div>
    <p class="hint" id="htRptStatus">Radio status: —</p>
    <div class="btns">
      <button class="btn go" id="htRptGo" type="button">Test repeater</button>
      <button class="btn stop" id="htRptStop" type="button" hidden>Stop</button>
      <button class="btn ghost" id="htRptRefresh" type="button">Refresh status</button>
    </div>
    <div class="httable"><table class="sigtable" id="htRptTable"></table></div>
    <div class="btns"><button class="btn ghost small" id="htRptCsv" type="button">⬇ Transmission log CSV</button><button class="btn ghost small" id="htRptClear" type="button">Clear</button></div>
  </section>

  <section class="card htcard" id="htChCard" hidden>
    <h2>Radio channels <small id="htChCount"></small></h2>
    <div class="btns"><button class="btn ghost small" id="htChScan" type="button">Scan these</button><button class="btn ghost small" id="htChCsv" type="button">⬇ CSV</button></div>
    <div class="httable"><table class="sigtable" id="htChTable"></table></div>
  </section>`;
}

// ═══ connection ═══

function setStatus(text: string, cls: "" | "ok" | "live" | "warn" | "err") {
  $("htStatus").textContent = text;
  $("htDot").className = "dot " + cls;
}

function renderInfo() {
  const t = $("htInfo");
  if (!radio || !radio.hello) { t.innerHTML = ""; return; }
  const c = radio.caps;
  const yes = (b: boolean) => (b ? "yes" : "no");
  t.innerHTML = [
    ["Port", esc(radio.label)],
    ["Firmware", esc(radio.hello.version || "?")],
    ["Live level (RSSI)", yes(c.rssi || c.regs)],
    ["Live tuning", yes(c.regs)],
    ["Remote PTT / channel select", yes(c.remote)],
    ["Band corrections (dB)", radio.dbmCorr.map((v, i) => `<span title="${BAND_NAMES[i]} MHz">${v > 0 ? "+" : ""}${v}</span>`).join(" ")],
    ["Battery", `<span id="htBatt">—</span>`],
  ].map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join("");
}

async function connect(pick: boolean) {
  if (!serialSupported()) { host.log("This browser has no Web Serial: use Chrome or Edge on a computer, or Chrome on Android", "err"); return; }
  try {
    let r: K5Radio;
    const granted = pick ? [] : await K5Radio.granted();
    r = granted.length === 1 ? new K5Radio(granted[0]) : await K5Radio.request();
    setStatus("Opening port…", "warn");
    await r.open();
    r.onClose = (why) => { if (radio === r) { host.log(`Radio: ${why}`, "warn"); disconnected(); } };
    setStatus("Talking to the radio…", "warn");
    const h = await r.connect();
    if (h.inLockScreen) host.log("The radio is on its lock screen: unlock it to read channels", "warn");
    const caps = await r.probe();
    await r.readDbmCorr();
    radio = r;
    renderInfo();
    const live = caps.regs;
    setStatus(`${h.version || "Radio"} · ${caps.remote ? "full control" : live ? "live control" : caps.rssi ? "level only" : "memory only"}`, live ? "ok" : "warn");
    host.log(`Radio connected: ${h.version} on ${r.label}; RSSI ${caps.rssi || caps.regs ? "yes" : "no"}, tuning ${live ? "yes" : "no"}`, "ok");
    if (!live) host.log("This firmware can't be tuned over the cable: radio scans need the F4HWN WebRx build. SDR scans of its channels still work.", "warn");
    $("htConnect").hidden = true;
    $("htDisconnect").hidden = false;
    ($("htReadCh") as HTMLButtonElement).disabled = false;
    $("htLiveCard").hidden = !(caps.rssi || caps.regs);
    ($("htTuneBtn") as HTMLButtonElement).disabled = !live;
    $("htRptCard").hidden = !caps.remote;
    if (caps.remote) { renderRptChannels(); void refreshStatus(); }
    ($("htRestore") as HTMLButtonElement).disabled = !live;
    if (live) { try { liveHz = await r.currentHz(); $("htLiveHz").textContent = fmtMHz(liveHz); } catch {} }
    const v = await r.battery();
    if (v !== null) $("htBatt").textContent = `${v.toFixed(2)} V`;
    updatePlanInfo();
  } catch (e: any) {
    if (e?.name === "NotFoundError") { setStatus("Not connected", ""); return; }
    setStatus("Not connected", "err");
    host.log(`Radio: ${e?.message || e}`, "err");
    try { await radio?.close(); } catch {}
    radio = null;
  }
}

function disconnected() {
  stopWatch();
  abort?.abort();
  radio = null;
  setStatus("Not connected", "");
  renderInfo();
  $("htConnect").hidden = false;
  $("htDisconnect").hidden = true;
  ($("htReadCh") as HTMLButtonElement).disabled = true;
  $("htLiveCard").hidden = true;
  $("htRptCard").hidden = true;
  rptAbort?.abort();
  updatePlanInfo();
}

async function disconnect() {
  const r = radio;
  disconnected();
  await r?.close();
  host.log("Radio disconnected; its own tuning was put back", "ok");
}

// ═══ channels ═══

async function readChannels() {
  if (!radio) return;
  const n = Math.max(1, Math.min(1024, Number(($("htChN") as HTMLInputElement).value) || setup.chCount));
  setup.chCount = n;
  save(SET_KEY, setup);
  const b = $("htReadCh") as HTMLButtonElement;
  b.disabled = true;
  try {
    stopWatch();
    channels = await radio.readChannels(n, (d, t) => { b.textContent = `Reading… ${Math.round((d / t) * 100)}%`; });
    save(CH_KEY, channels);
    host.log(`Read ${channels.length} programmed channels from slots 1–${n}`, "ok");
    renderChannels();
  } catch (e: any) {
    host.log(`Reading channels failed: ${e?.message || e}`, "err");
  } finally {
    b.textContent = "Read channels";
    b.disabled = false;
  }
}

function renderChannels() {
  $("htChCard").hidden = !channels.length;
  $("htChCount").textContent = channels.length ? `(${channels.length})` : "";
  $("htChTable").innerHTML = `<tr><th>#</th><th>Name</th><th>MHz</th><th>Mode</th><th>Tone RX/TX</th><th>Lists</th><th></th></tr>` +
    channels.map((c) => `<tr><td>${c.index + 1}</td><td>${esc(c.name)}</td><td class="mono">${fmtMHz(c.rxHz)}</td><td>${MODS[c.mod] ?? "?"}${c.narrow ? " N" : ""}${c.txLock ? " 🔒" : ""}</td><td>${esc(c.rxTone || "—")} / ${esc(c.txTone || "—")}</td><td>${listNames(c.scanlist)}</td>
      <td><button class="btn ghost small" type="button" data-ch-listen="${c.rxHz}">Listen</button>${radio?.caps.regs ? `<button class="btn ghost small" type="button" data-tune="${c.rxHz}">Radio</button>` : ""}${radio?.caps.remote ? `<button class="btn ghost small" type="button" data-select="${c.index}">Select</button>${c.shift ? `<button class="btn ghost small" type="button" data-rpt="${c.index}">Rpt test</button>` : ""}` : ""}</td></tr>`).join("");
  renderRptChannels();
}
function listNames(bits: number) {
  const l: number[] = [];
  for (let i = 0; i < 8; i++) if (bits & (1 << i)) l.push(i + 1);
  return l.join(",") || "—";
}

// ═══ setup form ═══

function bindForm() {
  const ids: [keyof Setup, string, "n" | "s"][] = [
    ["name", "htName", "s"], ["source", "htSource", "s"], ["target", "htTarget", "s"], ["preset", "htPreset", "s"],
    ["loMHz", "htLo", "n"], ["hiMHz", "htHi", "n"], ["stepKHz", "htStep", "n"], ["bwKHz", "htBw", "n"],
    ["settleMs", "htSettle", "n"], ["samples", "htSamples", "n"], ["holdOnHit", "htHold", "n"], ["passes", "htPasses", "n"],
    ["thrKind", "htThrKind", "s"], ["thrDbm", "htThr", "n"], ["marginDb", "htMargin", "n"], ["minBusyPct", "htMinBusy", "n"],
    ["chCount", "htChN", "n"], ["scanlistOnly", "htScanlist", "n"], ["listText", "htList", "s"],
    ["callsign", "htCall", "s"], ["rptTxMs", "htRptTx", "n"], ["rptLbtMs", "htRptLbt", "n"], ["rptListenS", "htRptListen", "n"], ["rptGapS", "htRptGap", "n"], ["rptMarginDb", "htRptMargin", "n"],
  ];
  const fill = () => {
    for (const [k, id] of ids) ($(id) as HTMLInputElement).value = String(setup[k]);
    ($("htTone") as HTMLInputElement).checked = setup.readTone;
    syncVisibility();
    updatePlanInfo();
  };
  for (const [k, id, t] of ids) {
    $(id).addEventListener("change", () => {
      const v = ($(id) as HTMLInputElement).value;
      (setup as any)[k] = t === "n" ? Number(v) : v;
      if (k === "preset") {
        const p = RANGE_PRESETS.find((x) => x.id === v);
        if (p) Object.assign(setup, { loMHz: p.loMHz, hiMHz: p.hiMHz, stepKHz: p.stepKHz, bwKHz: p.bwKHz });
        if (p?.note) host.log(`${p.label}: ${p.note}`);
      } else if (k === "loMHz" || k === "hiMHz" || k === "stepKHz") setup.preset = "";
      save(SET_KEY, setup);
      fill();
      if (k === "minBusyPct") renderSignals();
    });
  }
  fill();
  $("htTone").addEventListener("change", () => { setup.readTone = ($("htTone") as HTMLInputElement).checked; save(SET_KEY, setup); });
  renderProfiles();
  $("htProfSave").addEventListener("click", () => {
    const profs = load<Record<string, Setup>>(PROF_KEY, {});
    profs[setup.name || "Setup"] = { ...setup };
    save(PROF_KEY, profs);
    renderProfiles(setup.name);
    host.log(`Saved setup "${setup.name}"`, "ok");
  });
  $("htProfLoad").addEventListener("click", () => {
    const n = ($("htProfiles") as HTMLSelectElement).value;
    const p = load<Record<string, Setup>>(PROF_KEY, {})[n];
    if (p) { setup = { ...DEFAULTS, ...p }; save(SET_KEY, setup); fill(); }
  });
  $("htProfDel").addEventListener("click", () => {
    const n = ($("htProfiles") as HTMLSelectElement).value;
    const profs = load<Record<string, Setup>>(PROF_KEY, {});
    delete profs[n];
    try { localStorage.setItem(PROF_KEY, JSON.stringify(profs)); } catch {}
    renderProfiles();
  });
}

function renderProfiles(sel?: string) {
  const s = $("htProfiles") as HTMLSelectElement;
  const names = Object.keys(load<Record<string, Setup>>(PROF_KEY, {}));
  s.innerHTML = names.length ? names.map((n) => `<option${n === sel ? " selected" : ""}>${esc(n)}</option>`).join("") : `<option value="">None saved</option>`;
}

function syncVisibility() {
  document.querySelectorAll<HTMLElement>("#pane-ht [data-t]").forEach((el) => (el.hidden = el.dataset.t !== setup.target));
  document.querySelectorAll<HTMLElement>("#pane-ht [data-s]").forEach((el) => (el.hidden = setup.source === "sdr"));
  $("htThrMarginF").hidden = setup.thrKind !== "floor";
  $("htThrAbsF").hidden = setup.thrKind !== "abs";
}

/** Frequencies and labels for the current setup. */
function planFreqs(): { freqs: number[]; labels: Record<number, string>; stepHz: number } {
  const labels: Record<number, string> = {};
  if (setup.target === "channels") {
    const list = channels.filter((c) => !setup.scanlistOnly || c.scanlist & (1 << (setup.scanlistOnly - 1)));
    const freqs = [...new Set(list.map((c) => c.rxHz))].sort((a, b) => a - b);
    for (const c of list) labels[c.rxHz] ??= c.name || `CH${c.index + 1}`;
    return { freqs, labels, stepHz: setup.bwKHz * 1000 };
  }
  if (setup.target === "list") {
    const r = parseFreqList(setup.listText, (setup.stepKHz || 12.5) * 1000);
    if (r.errors.length) host.log(`Frequency list: couldn't read ${r.errors.slice(0, 3).join("; ")}${r.errors.length > 3 ? "…" : ""}`, "warn");
    if (r.freqs.length > 20000) throw new RangeError("More than 20000 frequencies in the list");
    return { freqs: r.freqs, labels: r.labels, stepHz: setup.bwKHz * 1000 };
  }
  if (setup.target === "signals") {
    const freqs = [...new Set(lastSignals.map((s) => s.hz))].sort((a, b) => a - b);
    for (const s of lastSignals) if (s.label) labels[s.hz] = s.label;
    return { freqs, labels, stepHz: setup.bwKHz * 1000 };
  }
  const stepHz = setup.stepKHz * 1000;
  return { freqs: expandRange(setup.loMHz * 1e6, setup.hiMHz * 1e6, stepHz), labels, stepHz };
}

function updatePlanInfo() {
  const el = $("htPlanInfo");
  if (!el) return;
  let p: ReturnType<typeof planFreqs>;
  try { p = planFreqs(); } catch (e: any) { el.textContent = e.message; return; }
  const n = p.freqs.length;
  const bad = p.freqs.filter((f) => !radioCanReceive(f)).length;
  const perStep = stepTimes.length ? stepTimes.reduce((a, b) => a + b, 0) / stepTimes.length : setup.settleMs + setup.samples * 12 + 20;
  const parts = [`${n} frequencies`];
  if (setup.source !== "sdr") parts.push(`≈ ${((n * perStep) / 1000).toFixed(1)} s per radio pass${stepTimes.length ? " (measured)" : " (estimate)"}`);
  if (bad && setup.source !== "sdr") parts.push(`${bad} outside the radio's receive range (630–840 MHz gap) will read as noise`);
  if (setup.target === "channels" && !channels.length) parts.push("read the radio's channels first");
  if (setup.target === "signals" && !lastSignals.length) parts.push("no signals from a previous test yet");
  if (setup.source !== "sdr" && !radio?.caps.regs) parts.push(radio ? "this firmware can't tune over the cable" : "radio not connected");
  if (setup.source !== "radio" && host.sdrKind() === "none") parts.push("no SDR connected");
  el.textContent = parts.join(" · ");
}

// ═══ scan run ═══

async function start() {
  if (abort) return;
  let p: ReturnType<typeof planFreqs>;
  try { p = planFreqs(); } catch (e: any) { host.log(e.message, "err"); return; }
  if (!p.freqs.length) { host.log("Nothing to scan: " + $("htPlanInfo").textContent, "warn"); return; }
  const plan: ScanPlan = {
    name: setup.name, source: setup.source, freqs: p.freqs, labels: p.labels, stepHz: p.stepHz, chBwHz: setup.bwKHz * 1000,
    settleMs: Math.max(0, setup.settleMs), samples: Math.max(1, setup.samples), passes: Math.max(0, setup.passes | 0),
    threshold: { kind: setup.thrKind, dbm: setup.thrDbm, marginDb: setup.marginDb }, holdOnHit: Math.max(0, setup.holdOnHit | 0),
  };
  const useRadio = plan.source !== "sdr", useSdr = plan.source !== "radio";
  if (useRadio && !radio?.caps.regs) { host.log(radio ? "This firmware can't tune over the cable: flash the F4HWN WebRx build, or measure with the SDR" : "Connect the radio first", "err"); return; }
  if (useSdr && host.sdrKind() === "none") { host.log("Connect an SDR first (SA tab), or measure with the radio only", "err"); return; }
  if (useSdr && host.sdrKind() === "remote") { host.log("Scans need a local RTL-SDR or HackRF, not a remote receiver", "err"); return; }

  stopWatch();
  abort = new AbortController();
  const sig = abort.signal;
  $("htStart").hidden = true;
  $("htStop").hidden = false;
  stepTimes = [];
  selected.clear();

  // SDR: use the live spectrum when the whole plan fits in the SA span, otherwise sweep.
  let collector: SweepCollector | null = null;
  let sweeping = false;
  let sweepUnits = 0, unitsPerSweep = 0, unitCount = 0;
  let sweepWait: (() => void) | null = null;
  const span = host.sdrSpan();
  const fitsSpan = !!span && host.sdrRunning() && p.freqs[0] - plan.chBwHz >= span[0] && p.freqs[p.freqs.length - 1] + plan.chBwHz <= span[1];
  if (useSdr && !fitsSpan) {
    collector = new SweepCollector(p.freqs, plan.chBwHz);
    try {
      const r = await host.startSweep(sweepRanges(p.freqs, Math.max(plan.chBwHz, 100e3)), (s) => collector!.add(s), undefined, {
        dwellMs: 30,
        onUnit: () => { unitCount++; if (unitsPerSweep && unitCount % unitsPerSweep === 0) { sweepUnits++; sweepWait?.(); } },
      });
      unitsPerSweep = typeof r === "number" ? r : 0;
      sweeping = true;
    } catch (e: any) {
      host.log(`SDR sweep: ${e?.message || e}`, "err");
      finish();
      return;
    }
  }
  const waitSweep = () => new Promise<void>((res) => {
    const t0 = Date.now();
    const target = sweepUnits + 1;
    const tick = () => (sweepUnits >= target || (collector && collector.coverage() >= 0.999 && !unitsPerSweep) || sig.aborted || Date.now() - t0 > 60000 ? res() : setTimeout(tick, 50));
    sweepWait = () => { if (sweepUnits >= target) res(); };
    tick();
  });

  const t0 = Date.now();
  let passT0 = Date.now();
  const n = p.freqs.length;
  const lastPass = new Map<number, Measurement>();
  host.log(`HT test "${plan.name}": ${n} frequencies with ${plan.source === "both" ? "radio + SDR" : plan.source}${fitsSpan && useSdr ? " (SDR live spectrum)" : ""}`, "ok");
  try {
    stats = await runScan(plan, {
      radio: useRadio ? async (hz) => {
        const s0 = performance.now();
        const m = await radio!.measure(hz, plan.settleMs, plan.samples);
        stepTimes.push(performance.now() - s0);
        if (stepTimes.length > 200) stepTimes.shift();
        liveLevel = m.dbm; liveHz = hz;
        return m.dbm;
      } : undefined,
      sdr: useSdr ? (hz, bw) => (collector ? collector.level(hz) : host.sdrPeak(hz, bw)) : undefined,
      beforePass: async () => {
        passT0 = Date.now();
        if (!useSdr) return;
        if (collector) {
          if (plan.source === "sdr") { collector.reset(); await waitSweep(); }
          else collector.reset();
        } else if (plan.source === "sdr") await new Promise((r) => setTimeout(r, 400)); // a fresh averaged frame
      },
      fix: () => host.fix(),
      tone: useRadio && setup.readTone && radio!.caps.regs ? async () => {
        await new Promise((r) => setTimeout(r, 120)); // the tone detector needs a moment on the signal
        const t = await radio!.tone();
        return t?.kind === "ctcss" ? t.label : t?.kind === "dcs" ? "DCS" : undefined;
      } : undefined,
    }, {
      onStep: (m, i) => {
        lastPass.set(m.hz, m);
        if (i % 4 === 0 || i === n - 1) {
          $("htProgFill").style.width = `${((i + 1) / n) * 100}%`;
          $("htRunInfo").textContent = `Pass ${(stats?.passes.length ?? 0) + 1} · ${fmtMHz(m.hz, 4)} MHz · ${i + 1}/${n}${m.radio !== undefined ? ` · radio ${num(m.radio)} dBm` : ""}${m.sdr !== undefined ? ` · SDR ${num(m.sdr)}` : ""}`;
          draw(lastPass);
        }
      },
      onPass: (r: PassResult, st: ScanStats) => {
        stats = st;
        const thr = plan.source === "sdr" ? r.thresholdSdr : r.thresholdRadio;
        $("htRunInfo").textContent = `Pass ${r.pass} done in ${(r.ms / 1000).toFixed(1)} s · ${r.hits} busy · floor ${num(plan.source === "sdr" ? r.floorSdr : r.floorRadio)} · threshold ${num(thr)} · running ${Math.round((Date.now() - t0) / 1000)} s`;
        lastSignals = st.signals();
        renderSignals();
        renderEvents();
        draw(lastPass, thr);
        saveResults(plan);
        updatePlanInfo();
        void passT0;
      },
    }, sig);
    if (stats) { lastSignals = stats.signals(); renderSignals(); renderEvents(); saveResults(plan); }
    host.log(`HT test "${plan.name}" ${sig.aborted ? "stopped" : "finished"}: ${stats?.passes.length ?? 0} passes, ${lastSignals.length} active signals`, "ok");
  } catch (e: any) {
    host.log(`HT test: ${e?.message || e}`, "err");
  } finally {
    if (sweeping) await host.stopSweep().catch(() => {});
    if (radio?.live) await radio.restore().catch(() => {});
    finish();
  }
}

function finish() {
  abort = null;
  $("htStart").hidden = false;
  $("htStop").hidden = true;
  $("htProgFill").style.width = "0%";
}

function saveResults(plan: ScanPlan) {
  save(RES_KEY, { at: Date.now(), plan: { ...plan, freqs: plan.freqs.length }, signals: lastSignals });
}

// ═══ results ═══

function renderSignals() {
  const min = (setup.minBusyPct || 0) / 100;
  const list = lastSignals.filter((s) => s.occupancy >= min);
  $("htSigCount").textContent = lastSignals.length ? `(${list.length}${list.length !== lastSignals.length ? ` of ${lastSignals.length}` : ""})` : "";
  const cc = stats?.crossCal();
  $("htCrossCal").textContent = cc ? `Radio − SDR over ${cc.n} signals: ${cc.offsetDb > 0 ? "+" : ""}${cc.offsetDb.toFixed(1)} dB. Add this to the SDR's offset to read radio-referenced dBm.` : "";
  const units = host.sdrUnits();
  $("htSigTable").innerHTML = list.length
    ? `<tr><th></th><th>MHz</th><th>Name</th><th>Busy</th><th>Tx</th><th>Tone</th><th>Radio dBm</th><th>SDR ${esc(units)}</th><th>Last</th><th></th></tr>` +
      list.map((s) => `<tr><td><input type="checkbox" data-sel="${s.hz}"${selected.has(s.hz) ? " checked" : ""} aria-label="Select ${fmtMHz(s.hz)}"></td>
        <td class="mono">${fmtMHz(s.hz)}${s.hi > s.lo ? `<small> ±${((s.hi - s.lo) / 2e3).toFixed(1)}k</small>` : ""}</td><td>${esc(s.label || "")}</td>
        <td><span class="busybar" style="--p:${(s.occupancy * 100).toFixed(0)}%"></span>${(s.occupancy * 100).toFixed(0)}% <small>${s.hits}/${s.passes}</small></td>
        <td title="transmissions · air time">${s.events ?? 0}<small> · ${fmtDur(s.airtimeMs ?? 0)}</small></td><td class="mono">${esc(s.tone || "")}</td>
        <td class="mono">${num(s.peakRadio)}</td><td class="mono">${num(s.peakSdr)}</td><td>${ago(s.lastHit)}</td>
        <td><button class="btn ghost small" type="button" data-ch-listen="${s.hz}">Listen</button>${radio?.caps.regs ? `<button class="btn ghost small" type="button" data-tune="${s.hz}">Radio</button>` : ""}</td></tr>`).join("")
    : `<tr><td class="hint">No busy frequencies yet. Run a test, or lower the threshold.</td></tr>`;
}

function metaFor(): Record<string, string | number> {
  return {
    test: setup.name, created: new Date().toISOString(), source: setup.source, target: setup.target,
    range_mhz: setup.target === "range" ? `${setup.loMHz}-${setup.hiMHz}` : "", step_khz: setup.stepKHz, bw_khz: setup.bwKHz,
    threshold: setup.thrKind === "abs" ? `${setup.thrDbm} dBm` : `floor + ${setup.marginDb} dB`, passes: stats?.passes.length ?? 0,
    radio: radio?.hello?.version ?? "", sdr_units: host.sdrUnits(),
  };
}

async function storeSelected() {
  if (!radio) { host.log("Connect the radio first", "warn"); return; }
  const items = lastSignals.filter((s) => selected.has(s.hz));
  if (!items.length) { host.log("Tick the signals to store first", "warn"); return; }
  const ok = confirm(`Store ${items.length} receive-only channel(s) in the radio's first empty slots?\n\nUsed channels are never overwritten. TX is locked on each. Switch the radio off and on afterwards to see them.`);
  if (!ok) return;
  const b = $("htStore") as HTMLButtonElement;
  b.disabled = true;
  b.textContent = "Storing…";
  try {
    stopWatch();
    const slots = await radio.addRxChannels(items.map((s) => ({
      hz: s.hz, name: (s.label || `S${(s.hz / 1e6).toFixed(3)}`).slice(0, 10), am: modeFor(s.hz, setup.bwKHz * 1000) === "AM", narrow: setup.bwKHz <= 12.5, stepHz: setup.stepKHz * 1000,
    })));
    host.log(`Stored ${slots.length} channels in slots ${slots.map((s) => s + 1).join(", ")}. Switch the radio off and on to load them.`, "ok");
  } catch (e: any) {
    host.log(`Storing channels failed: ${e?.message || e}`, "err");
  } finally {
    b.disabled = false;
    b.textContent = "Store selected in radio";
  }
}

const fmtDur = (ms: number) => (ms < 60000 ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s` : `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`);

function renderEvents() {
  const ev = stats?.events ?? [];
  $("htEvCount").textContent = ev.length ? `(${ev.length})` : "";
  const now = Date.now();
  const rows = ev.slice(-200).reverse();
  $("htEvTable").innerHTML = rows.length
    ? `<tr><th>Start</th><th>MHz</th><th>Name</th><th>Length</th><th>Peak</th><th>Tone</th></tr>` +
      rows.map((e) => `<tr${e.end ? "" : ' class="onair"'}><td>${new Date(e.start).toLocaleTimeString()}</td><td class="mono">${fmtMHz(e.hz)}</td><td>${esc(e.label || "")}</td>
        <td>${e.end ? fmtDur(e.end - e.start) : `on air ${fmtDur(now - e.start)}`}</td><td class="mono">${num(e.peak)}</td><td class="mono">${esc(e.tone || "")}</td></tr>`).join("")
    : `<tr><td class="hint">No transmissions logged yet.</td></tr>`;
}

// ═══ repeater test ═══

function renderRptChannels() {
  const sel = $("htRptCh") as HTMLSelectElement | null;
  if (!sel) return;
  const keep = sel.value;
  const rpt = channels.filter((c) => c.shift);
  const lists = [...new Set(channels.flatMap((c) => [1, 2, 3, 4, 5, 6, 7, 8].filter((n) => c.scanlist & (1 << (n - 1)))))].sort();
  sel.innerHTML = `<option value="cur">The radio's current channel</option>` +
    rpt.map((c) => `<option value="${c.index}">${c.index + 1} · ${esc(c.name || "")} ${fmtMHz(c.rxHz, 4)} (${c.shift === 1 ? "+" : "−"}${(c.offsetHz / 1e6).toFixed(3)})${c.txTone ? " " + esc(c.txTone) : ""}</option>`).join("") +
    (rpt.length > 1 ? `<option value="all">All ${rpt.length} repeater channels (one after another)</option>` : "") +
    lists.map((n) => `<option value="list${n}">Repeater channels in scan list ${n}</option>`).join("");
  if (Array.from(sel.options).some((o) => o.value === keep)) sel.value = keep;
}

function showStatus(s: RadioStatus) {
  $("htRptStatus").textContent = `Radio status: ${s.channel < 1024 ? `channel ${s.channel + 1}` : "frequency mode"} · RX ${fmtMHz(s.rxHz, 4)} · TX ${fmtMHz(s.txHz, 4)}${Math.abs(s.txHz - s.rxHz) > 1000 ? ` (${s.txHz > s.rxHz ? "+" : "−"}${(Math.abs(s.txHz - s.rxHz) / 1e6).toFixed(3)} MHz)` : " (simplex)"}` +
    `${s.txTone ? ` · TX tone ${s.txTone}` : " · no TX tone"}${s.transmitting ? " · TRANSMITTING" : s.squelchOpen ? " · receiving" : ""}${s.pttSession ? " · one-push PTT is on (turn it off for remote PTT)" : ""}${s.mainScreen ? "" : " · not on the main screen"}`;
}

const VERDICT: Record<string, string> = { answered: "✅ answered", "no-answer": "❌ no answer", busy: "⏸ busy, skipped", "no-tx": "⚠ didn't transmit", "simplex-reply": "↩ reply heard", error: "⚠ error" };

function renderRpt() {
  $("htRptTable").innerHTML = rptResults.length
    ? `<tr><th>Time</th><th>Ch</th><th>Output / input</th><th>Result</th><th>Hang</th><th>Tone</th><th>SDR</th><th>Note</th></tr>` +
      rptResults.slice().reverse().map((r) => `<tr><td>${new Date(r.t).toLocaleTimeString()}</td><td>${r.channel < 1024 ? r.channel + 1 : "VFO"} ${esc(r.name)}</td>
        <td class="mono">${fmtMHz(r.rxHz, 4)}<small> / ${fmtMHz(r.txHz, 4)}${r.txTone ? " " + esc(r.txTone) : ""}</small></td><td>${VERDICT[r.verdict] ?? r.verdict}</td>
        <td>${r.tailMs ? `${(r.tailMs / 1000).toFixed(1)}s <small>${num(r.tailPeakDbm, 0)} dBm</small>` : "—"}</td><td class="mono">${esc(r.toneHeard || "")}</td>
        <td>${Number.isFinite(r.sdrOutputRise) ? `out +${r.sdrOutputRise.toFixed(0)} dB` : ""}${Number.isFinite(r.sdrInputErrHz) ? `<small> · TX err ${r.sdrInputErrHz > 0 ? "+" : ""}${r.sdrInputErrHz.toFixed(0)} Hz</small>` : ""}</td>
        <td class="note">${esc(r.note)}</td></tr>`).join("")
    : `<tr><td class="hint">No repeater tests yet.</td></tr>`;
}

async function refreshStatus() {
  if (!radio?.caps.remote) return null;
  try { const s = await radio.status(); showStatus(s); return s; } catch (e: any) { host.log(`Status: ${e?.message || e}`, "warn"); return null; }
}

async function runRepeaterTests() {
  if (!radio?.caps.remote) { host.log("Repeater tests need the webRx firmware (PTT over the cable)", "err"); return; }
  if (abort || rptAbort) { host.log("Stop the scan first", "warn"); return; }
  if (!setup.callsign.trim()) { host.log("Enter your callsign: every transmission is logged with it", "warn"); $("htCall").focus(); return; }
  if (!($("htLicence") as HTMLInputElement).checked) { host.log("Tick the licence box to enable transmitting", "warn"); return; }
  const v = ($("htRptCh") as HTMLSelectElement).value;
  let list: (Channel | null)[];
  if (v === "cur") list = [null];
  else if (v === "all") list = channels.filter((c) => c.shift);
  else if (v.startsWith("list")) { const n = Number(v.slice(4)); list = channels.filter((c) => c.shift && c.scanlist & (1 << (n - 1))); }
  else list = channels.filter((c) => c.index === Number(v));
  if (!list.length) { host.log("No channels to test", "warn"); return; }
  const txMs = Math.max(300, Math.min(3000, setup.rptTxMs || 1000));
  if (!txAgreed) {
    const ok = confirm(`This keys your radio's transmitter for ${(txMs / 1000).toFixed(1)} s on ${list.length === 1 ? "one channel" : `${list.length} channels, one at a time`}, only when the channel is clear.\n\nTransmit as ${setup.callsign.trim().toUpperCase()}?`);
    if (!ok) return;
    txAgreed = true;
  }
  stopWatch();
  rptAbort = new AbortController();
  const sig = rptAbort.signal;
  $("htRptGo").hidden = true;
  $("htRptStop").hidden = false;
  const call = setup.callsign.trim().toUpperCase();
  try {
    for (let i = 0; i < list.length && !sig.aborted; i++) {
      const c = list[i];
      if (c) { $("htRptStatus").textContent = `Selecting channel ${c.index + 1}…`; showStatus(await radio.selectChannel(c.index)); await new Promise((r) => setTimeout(r, 400)); }
      else await refreshStatus();
      $("htRptStatus").textContent += " · listening before transmit…";
      const res = await testRepeater({
        status: () => radio!.status(),
        ready: () => radio!.pttReady((ms) => { $("htRptStatus").textContent = `Waiting ${Math.ceil(ms / 1000)} s for the radio to leave programming mode…`; }),
        rssi: async () => (await radio!.rssi()).dbm,
        keyFor: (ms, tick, ab) => radio!.keyFor(ms, tick, ab),
        tone: radio.caps.regs ? () => radio!.tone() : undefined,
        sdrPeak: (hz, bw) => host.sdrPeakAt(hz, bw),
        fix: () => host.fix(),
      }, { txMs, lbtMs: Math.max(500, setup.rptLbtMs), listenMs: Math.max(1000, setup.rptListenS * 1000), marginDb: setup.rptMarginDb, busyMarginDb: setup.rptMarginDb }, { name: c?.name ?? "", callsign: call }, sig);
      rptResults.push(res);
      if (rptResults.length > 500) rptResults.shift();
      save(RPT_KEY, rptResults);
      renderRpt();
      host.log(`Repeater ${fmtMHz(res.rxHz, 4)}: ${res.note}`, res.verdict === "answered" ? "ok" : res.verdict === "no-tx" || res.verdict === "error" ? "err" : "warn");
      if (i + 1 < list.length && !sig.aborted) {
        const gap = Math.max(5, setup.rptGapS) * 1000, g0 = Date.now();
        while (Date.now() - g0 < gap && !sig.aborted) { $("htRptStatus").textContent = `Next channel in ${Math.ceil((gap - (Date.now() - g0)) / 1000)} s`; await new Promise((r) => setTimeout(r, 250)); }
      }
    }
  } catch (e: any) {
    host.log(`Repeater test: ${e?.message || e}`, "err");
  } finally {
    try { await radio?.ptt(false); } catch {}
    rptAbort = null;
    $("htRptGo").hidden = false;
    $("htRptStop").hidden = true;
    await refreshStatus();
  }
}

// ═══ live ═══

function stopWatch() {
  if (watchT) clearTimeout(watchT);
  watchT = 0;
  $("htWatch")?.setAttribute("aria-pressed", "false");
}

async function watchLoop() {
  if (!watchT || !radio || abort) return;
  try {
    const l = await radio.rssi(liveHz);
    liveLevel = l.dbm;
    $("htLiveNoise").textContent = `${l.noise} / ${l.glitch}`;
    showLive();
  } catch (e: any) {
    host.log(`Level: ${e?.message || e}`, "warn");
    stopWatch();
    return;
  }
  watchT = window.setTimeout(watchLoop, 150);
}

function showLive() {
  if (!Number.isFinite(liveLevel)) return;
  $("htMeterNum").textContent = liveLevel.toFixed(0);
  $("htMeterFill").style.height = `${Math.max(0, Math.min(100, ((liveLevel + 130) / 90) * 100))}%`;
  if (liveHz) $("htLiveHz").textContent = fmtMHz(liveHz);
  const s = liveHz ? host.sdrPeak(liveHz, setup.bwKHz * 1000) : NaN;
  $("htLiveSdr").textContent = Number.isFinite(s) ? `${s.toFixed(1)} ${host.sdrUnits()}` : "—";
}

async function tuneRadio(hz: number) {
  if (!radio?.caps.regs) return;
  if (abort) { host.log("Stop the test first", "warn"); return; }
  try {
    await radio.tune(hz);
    liveHz = hz;
    $("htLiveHz").textContent = fmtMHz(hz);
    ($("htTuneIn") as HTMLInputElement).value = (hz / 1e6).toFixed(5);
    if (!watchT) { watchT = 1; $("htWatch").setAttribute("aria-pressed", "true"); void watchLoop(); }
    host.log(`Radio tuned to ${fmtMHz(hz)} MHz (until "Give back to radio" or disconnect)`, "ok");
  } catch (e: any) {
    host.log(`Tune: ${e?.message || e}`, "err");
  }
}

// ═══ chart ═══

function draw(last: Map<number, Measurement>, thr?: number) {
  const c = $("htCanvas") as HTMLCanvasElement;
  if (!c || !stats) return;
  const w = (c.width = Math.max(200, c.clientWidth * devicePixelRatio));
  const h = (c.height = 180 * devicePixelRatio);
  const g = c.getContext("2d")!;
  const css = getComputedStyle(document.documentElement);
  const col = (v: string, d: string) => css.getPropertyValue(v).trim() || d;
  g.clearRect(0, 0, w, h);
  const all = [...stats.by.values()];
  const key = setup.source === "sdr" ? "sdr" : "radio";
  const peakKey = key === "sdr" ? "peakSdr" : "peakRadio";
  const vals = all.flatMap((s) => [s[peakKey], last.get(s.hz)?.[key] ?? NaN]).filter(Number.isFinite) as number[];
  if (!vals.length) return;
  const lo = Math.floor(Math.min(...vals) / 10) * 10 - 5, hi = Math.ceil(Math.max(...vals) / 10) * 10 + 5;
  const y = (v: number) => h - ((v - lo) / (hi - lo)) * (h - 16 * devicePixelRatio) - 2;
  const bw = w / all.length;
  g.fillStyle = col("--accent", "#3b82f6");
  all.forEach((s, i) => {
    const v = last.get(s.hz)?.[key];
    if (v === undefined || !Number.isFinite(v)) return;
    g.fillRect(i * bw, y(v), Math.max(1, bw - (bw > 3 ? 1 : 0)), h - y(v));
  });
  g.strokeStyle = col("--warn", "#f59e0b");
  g.lineWidth = devicePixelRatio;
  g.beginPath();
  all.forEach((s, i) => { const v = s[peakKey]; if (Number.isFinite(v)) { i === 0 ? g.moveTo(i * bw, y(v)) : g.lineTo((i + 0.5) * bw, y(v)); } });
  g.stroke();
  if (thr !== undefined && Number.isFinite(thr)) {
    g.setLineDash([6, 4]);
    g.strokeStyle = col("--err", "#ef4444");
    g.beginPath(); g.moveTo(0, y(thr)); g.lineTo(w, y(thr)); g.stroke();
    g.setLineDash([]);
  }
  g.fillStyle = col("--muted", "#94a3b8");
  g.font = `${11 * devicePixelRatio}px system-ui`;
  g.fillText(`${hi} ${key === "sdr" ? host.sdrUnits() : "dBm"}`, 4, 12 * devicePixelRatio);
  g.fillText(`${lo}`, 4, h - 18 * devicePixelRatio);
  const f0 = all[0].hz, f1 = all[all.length - 1].hz;
  const t1 = `${fmtMHz(f1, 3)} MHz`;
  g.fillStyle = "rgba(7,13,24,.75)";
  g.fillRect(0, h - 15 * devicePixelRatio, w, 15 * devicePixelRatio);
  g.fillStyle = col("--muted", "#94a3b8");
  g.fillText(`${fmtMHz(f0, 3)}`, 4, h - 4);
  g.fillText(t1, w - g.measureText(t1).width - 4, h - 4);
}

// ═══ init ═══

export function initHt(h: HtHost) {
  host = h;
  const pane = document.getElementById("pane-ht");
  if (!pane) return;
  setup = load(SET_KEY, DEFAULTS);
  try { channels = JSON.parse(localStorage.getItem(CH_KEY) || "[]"); } catch { channels = []; }
  try { lastSignals = JSON.parse(localStorage.getItem(RES_KEY) || "null")?.signals ?? []; } catch { lastSignals = []; }
  render(pane);
  $("htSupport").textContent = serialSupported()
    ? "Uses Web Serial at 38400 baud. The browser asks which port the first time."
    : "This browser has no Web Serial. Use Chrome or Edge on a computer, or Chrome on Android with a USB-OTG cable.";
  ($("htConnect") as HTMLButtonElement).disabled = !serialSupported();
  bindForm();
  renderChannels();
  renderSignals();

  $("htConnect").addEventListener("click", () => connect(false));
  $("htDisconnect").addEventListener("click", () => disconnect());
  $("htReadCh").addEventListener("click", () => readChannels());
  $("htStart").addEventListener("click", () => start());
  $("htStop").addEventListener("click", () => abort?.abort());
  $("htTuneBtn").addEventListener("click", () => {
    const v = parseFloat(($("htTuneIn") as HTMLInputElement).value);
    if (Number.isFinite(v) && v > 0) void tuneRadio(v * 1e6);
  });
  $("htTuneIn").addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter") $("htTuneBtn").click(); });
  $("htWatch").addEventListener("click", () => {
    if (watchT) { stopWatch(); return; }
    if (abort) return;
    watchT = 1;
    $("htWatch").setAttribute("aria-pressed", "true");
    void watchLoop();
  });
  $("htRestore").addEventListener("click", async () => {
    if (!radio) return;
    stopWatch();
    await radio.restore().catch(() => {});
    try { liveHz = await radio.currentHz(); $("htLiveHz").textContent = fmtMHz(liveHz); } catch {}
    host.log("The radio has its own frequency back", "ok");
  });
  $("htCsv").addEventListener("click", () => stats ? download(`ht_signals_${stamp()}.csv`, signalsCsv(stats, metaFor())) : host.log("Run a test first", "warn"));
  $("htCsvSteps").addEventListener("click", () => stats ? download(`ht_steps_${stamp()}.csv`, stepsCsv(stats)) : host.log("Run a test first", "warn"));
  $("htChirp").addEventListener("click", () => {
    const list = lastSignals.filter((s) => !selected.size || selected.has(s.hz));
    if (!list.length) { host.log("No signals to export", "warn"); return; }
    download(`ht_chirp_${stamp()}.csv`, chirpCsv(list, setup.bwKHz * 1000, setup.stepKHz * 1000));
  });
  $("htStore").addEventListener("click", () => storeSelected());
  $("htSelAll").addEventListener("click", () => {
    const all = lastSignals.every((s) => selected.has(s.hz));
    selected.clear();
    if (!all) lastSignals.forEach((s) => selected.add(s.hz));
    renderSignals();
  });
  $("htClear").addEventListener("click", () => {
    if (abort) return;
    stats = null; lastSignals = []; selected.clear();
    renderEvents();
    try { localStorage.removeItem(RES_KEY); } catch {}
    renderSignals();
    const c = $("htCanvas") as HTMLCanvasElement; c.getContext("2d")?.clearRect(0, 0, c.width, c.height);
  });
  $("htChScan").addEventListener("click", () => {
    setup.target = "channels";
    ($("htTarget") as HTMLSelectElement).value = "channels";
    $("htTarget").dispatchEvent(new Event("change"));
    $("htStart").scrollIntoView({ behavior: "smooth", block: "center" });
  });
  $("htChCsv").addEventListener("click", () => {
    const rows = ["slot,name,rx_mhz,offset_mhz,shift,mode,narrow,rx_tone,tx_tone,tx_lock,scanlists"].concat(
      channels.map((c) => [c.index + 1, `"${c.name.replace(/"/g, '""')}"`, fmtMHz(c.rxHz), fmtMHz(c.offsetHz), ["", "+", "-"][c.shift] ?? "", MODS[c.mod] ?? "", c.narrow ? 1 : 0, c.rxTone, c.txTone, c.txLock ? 1 : 0, listNames(c.scanlist)].join(",")));
    download(`radio_channels_${stamp()}.csv`, rows.join("\n") + "\n");
  });
  try { rptResults = JSON.parse(localStorage.getItem(RPT_KEY) || "[]"); } catch { rptResults = []; }
  renderRpt();
  renderEvents();
  $("htRptGo").addEventListener("click", () => runRepeaterTests());
  $("htRptStop").addEventListener("click", () => rptAbort?.abort());
  $("htRptRefresh").addEventListener("click", () => refreshStatus());
  $("htRptCsv").addEventListener("click", () => rptResults.length ? download(`tx_log_${stamp()}.csv`, repeaterCsv(rptResults)) : host.log("No repeater tests yet", "warn"));
  $("htRptClear").addEventListener("click", () => { if (confirm("Clear the repeater results and transmission log on this device?")) { rptResults = []; save(RPT_KEY, []); renderRpt(); } });
  $("htEvCsv").addEventListener("click", () => stats?.events.length ? download(`ht_activity_${stamp()}.csv`, eventsCsv(stats)) : host.log("No transmissions logged yet", "warn"));
  pane.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.sel) { const hz = Number(t.dataset.sel); t.checked ? selected.add(hz) : selected.delete(hz); }
  });
  pane.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-ch-listen],[data-tune],[data-select],[data-rpt]");
    if (!b) return;
    if (b.dataset.select) {
      if (abort || rptAbort) { host.log("Stop the test first", "warn"); return; }
      void radio?.selectChannel(Number(b.dataset.select)).then((s) => { showStatus(s); liveHz = s.rxHz; host.log(`Radio on channel ${s.channel + 1}`, "ok"); }).catch((er) => host.log(String(er?.message || er), "err"));
      return;
    }
    if (b.dataset.rpt) {
      ($("htRptCh") as HTMLSelectElement).value = b.dataset.rpt;
      $("htRptCard").scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (b.dataset.chListen) { const hz = Number(b.dataset.chListen); host.listen(hz, modeFor(hz, setup.bwKHz * 1000) === "AM"); }
    else if (b.dataset.tune) void tuneRadio(Number(b.dataset.tune));
  });
  window.addEventListener("webrx:tab", (e) => { if ((e as CustomEvent).detail === "ht") { updatePlanInfo(); renderSignals(); } });
  window.addEventListener("beforeunload", () => { rptAbort?.abort(); if (radio?.caps.remote) void radio.ptt(false).catch(() => {}); void radio?.restore(); });
  setInterval(() => { if (!abort && !watchT && liveHz && document.body.dataset.tab === "ht") showLive(); }, 1000);
}

/** For the status panel / other tabs. */
export function htState(): { connected: boolean; caps: Caps | null; running: boolean } {
  return { connected: !!radio, caps: radio?.caps ?? null, running: !!abort };
}
