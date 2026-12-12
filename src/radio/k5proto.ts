// Quansheng UV-K5 family (UV-K58 / UV-K5 V3 / UV-K1, PY32F071) serial protocol.
// Pure functions only: framing, obfuscation, CRC, command builders, reply
// decoders, the V3 channel/name/attribute layout and BK4819 helpers.
//
// Checked against the F4HWN V3 source (armel/uv-k1-k5v3-firmware-custom,
// App/app/uart.c, App/settings.c, App/driver/eeprom_compat.c, Dec 2026):
//
//   host → radio : AB CD | len u16 LE | XOR16( payload ‖ crc16 LE ) | DC BA
//   radio → host : AB CD | len u16 LE | XOR16( reply ‖ FF FF )      | DC BA
//   payload      : id u16 | size u16 | data          (size = data length)
//   crc          : CRC-16/XMODEM over the clear payload; the radio checks it.
//
// Commands used here:
//   0x0514 hello (timestamp)            → 0x0515 version[16], aes, lock, pad[2], challenge[16]
//   0x051B read  (off u16, n u8, pad, ts)→ 0x051C off u16, n u8, pad, data[n]   (n ≤ 128)
//   0x051D write (off u16, n u8, allowPw, ts, data) → 0x051E off u16   (8-byte pages)
//   0x0527 RSSI                          → 0x0528 rssi u16 (9 bit), noise u8, glitch u8   [ENABLE_EXTRA_UART_CMD]
//   0x0529 battery                       → 0x052A voltage u16 (×10 mV), current u16      [ENABLE_EXTRA_UART_CMD]
//   0x0601 read BK4819 reg (reg u8)      → 0x0601 reg u8, value u16                       [ENABLE_UART_RW_BK_REGS]
//   0x0602 write BK4819 reg (reg u8, value u16), no reply                                [ENABLE_UART_RW_BK_REGS]
//
// webRx firmware additions (ENABLE_WEBRX_REMOTE, see firmware/f4hwn-webrx.patch):
//   0x0830 PTT (state u8, hold ×100 ms u8) → 0x0831 status, active, transmitting, 0
//          status: 0 ok, 1 one-push PTT mode, 2 programming session active, 3 not on main screen
//   0x0832 select channel (ch u16, 0-based) → 0x0833 status (0 queued, 1 invalid), 0, ch u16
//   0x0834 status → 0x0835 function, vfo, channel u16, rx u32, tx u32 (10 Hz), rxType, rxCode,
//          txType, txCode, pttSession, screen, remoteActive, 0

export const BAUD = 38400;
export const KEY = new Uint8Array([0x16, 0x6c, 0x14, 0xe6, 0x2e, 0x91, 0x0d, 0x40, 0x21, 0x35, 0xd5, 0x40, 0x13, 0x03, 0xe9, 0x80]);

export const CMD = {
  HELLO: 0x0514, HELLO_R: 0x0515,
  READ: 0x051b, READ_R: 0x051c,
  WRITE: 0x051d, WRITE_R: 0x051e,
  RSSI: 0x0527, RSSI_R: 0x0528,
  BATT: 0x0529, BATT_R: 0x052a,
  REG_R: 0x0601, REG_W: 0x0602,
  PTT: 0x0830, PTT_R: 0x0831,
  SELECT: 0x0832, SELECT_R: 0x0833,
  STATUS: 0x0834, STATUS_R: 0x0835,
} as const;

/** V3 EEPROM map (eeprom_compat.c). */
export const MAP = {
  CH_BASE: 0x0000, // 1024 × 16 B channel records
  NAME_BASE: 0x4000, // 1024 × 16 B names (10 chars used)
  ATTR_BASE: 0x8000, // 1024 × 2 B attributes
  CH_MAX: 1024,
  DBM_CORR: 0xa0b9, // 7 × int8, per band
} as const;

/** BK4819 registers used for live tuning (driver/bk4819.c, app/spectrum.c SetF). */
export const REG = { CTRL: 0x30, GPIO: 0x33, FREQ_LO: 0x38, FREQ_HI: 0x39, RSSI: 0x67, NOISE: 0x65, GLITCH: 0x63, CTC: 0x68, CDC_HI: 0x69, CDC_LO: 0x6a } as const;
export const GPIO_VHF_LNA = 0x40 >> 4; // GPIO4 pin 32
export const GPIO_UHF_LNA = 0x40 >> 3; // GPIO3 pin 31
export const VHF_UHF_SPLIT_HZ = 280e6;

/** Receive coverage of the BK4819 with expanded RX enabled (no RX between 630 and 840 MHz). */
export const RX_RANGES_HZ: [number, number][] = [[18e6, 630e6], [840e6, 1300e6]];
export function radioCanReceive(hz: number): boolean {
  return RX_RANGES_HZ.some(([a, b]) => hz >= a && hz <= b);
}

// ── CRC / obfuscation ─────────────────────────────────────────

export function crc16xmodem(data: Uint8Array, from = 0, to = data.length): number {
  let crc = 0;
  for (let i = from; i < to; i++) {
    crc ^= data[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function xorKey(buf: Uint8Array): Uint8Array {
  const out = new Uint8Array(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ KEY[i % 16];
  return out;
}

// ── frames ────────────────────────────────────────────────────

export function buildFrame(id: number, data: Uint8Array = new Uint8Array(0)): Uint8Array {
  const payload = new Uint8Array(4 + data.length);
  const dv = new DataView(payload.buffer);
  dv.setUint16(0, id, true);
  dv.setUint16(2, data.length, true);
  payload.set(data, 4);
  const crc = crc16xmodem(payload);
  const body = new Uint8Array(payload.length + 2);
  body.set(payload);
  body[payload.length] = crc & 0xff;
  body[payload.length + 1] = crc >> 8;
  const ob = xorKey(body);
  const f = new Uint8Array(4 + ob.length + 2);
  f[0] = 0xab; f[1] = 0xcd;
  f[2] = payload.length & 0xff; f[3] = payload.length >> 8;
  f.set(ob, 4);
  f[f.length - 2] = 0xdc; f[f.length - 1] = 0xba;
  return f;
}

export interface Reply {
  id: number;
  data: Uint8Array; // reply data after the 4-byte reply header
}

/**
 * Streaming decoder for radio → host frames. Bytes that are not a valid
 * AB CD … DC BA frame (K5Viewer screen frames, line noise) are skipped.
 */
export class FrameParser {
  private buf = new Uint8Array(0);
  /** Bytes thrown away while resynchronising (diagnostics). */
  dropped = 0;

  push(chunk: Uint8Array): Reply[] {
    const b = new Uint8Array(this.buf.length + chunk.length);
    b.set(this.buf);
    b.set(chunk, this.buf.length);
    this.buf = b;
    const out: Reply[] = [];
    let i = 0;
    for (;;) {
      while (i + 1 < this.buf.length && !(this.buf[i] === 0xab && this.buf[i + 1] === 0xcd)) { i++; this.dropped++; }
      if (i + 4 > this.buf.length) break;
      const len = this.buf[i + 2] | (this.buf[i + 3] << 8);
      if (len > 512) { i += 2; this.dropped += 2; continue; }
      const end = i + 4 + len + 4;
      if (end > this.buf.length) break;
      if (this.buf[end - 2] !== 0xdc || this.buf[end - 1] !== 0xba) { i += 2; this.dropped += 2; continue; }
      const clear = xorKey(this.buf.subarray(i + 4, i + 4 + len));
      if (len >= 4) {
        const id = clear[0] | (clear[1] << 8);
        const size = clear[2] | (clear[3] << 8);
        out.push({ id, data: clear.slice(4, 4 + Math.min(size, len - 4)) });
      }
      i = end;
    }
    this.buf = this.buf.slice(i);
    return out;
  }
}

// ── command builders ──────────────────────────────────────────

const u32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return b; };

export function helloFrame(ts: number) { return buildFrame(CMD.HELLO, u32(ts)); }
export function readFrame(off: number, n: number, ts: number) {
  if (n < 1 || n > 128) throw new RangeError("read size 1..128");
  const d = new Uint8Array(8); const v = new DataView(d.buffer);
  v.setUint16(0, off, true); d[2] = n; d[3] = 0; v.setUint32(4, ts >>> 0, true);
  return buildFrame(CMD.READ, d);
}
export function writeFrame(off: number, bytes: Uint8Array, ts: number) {
  if (off % 8 || bytes.length % 8 || bytes.length === 0 || bytes.length > 128) throw new RangeError("writes are whole 8-byte pages, ≤128 B");
  const d = new Uint8Array(8 + bytes.length); const v = new DataView(d.buffer);
  v.setUint16(0, off, true); d[2] = bytes.length; d[3] = 0; v.setUint32(4, ts >>> 0, true); d.set(bytes, 8);
  return buildFrame(CMD.WRITE, d);
}
export function rssiFrame() { return buildFrame(CMD.RSSI); }
export function battFrame() { return buildFrame(CMD.BATT); }
export function regReadFrame(reg: number) { return buildFrame(CMD.REG_R, new Uint8Array([reg & 0xff])); }
export function regWriteFrame(reg: number, value: number) { return buildFrame(CMD.REG_W, new Uint8Array([reg & 0xff, value & 0xff, (value >> 8) & 0xff])); }

export function pttFrame(on: boolean, hold100ms = 5) { return buildFrame(CMD.PTT, new Uint8Array([on ? 1 : 0, Math.max(1, Math.min(10, hold100ms))])); }
export function selectFrame(ch: number) { return buildFrame(CMD.SELECT, new Uint8Array([ch & 0xff, (ch >> 8) & 0xff])); }
export function statusFrame() { return buildFrame(CMD.STATUS); }

// ── reply decoders ────────────────────────────────────────────

export interface Hello { version: string; hasCustomAesKey: boolean; inLockScreen: boolean }
export function decodeHello(d: Uint8Array): Hello {
  let v = "";
  for (let i = 0; i < 16 && i < d.length && d[i]; i++) v += String.fromCharCode(d[i]);
  return { version: v.trim(), hasCustomAesKey: !!d[16], inLockScreen: !!d[17] };
}
export function decodeRead(d: Uint8Array): { off: number; data: Uint8Array } {
  const off = d[0] | (d[1] << 8), n = d[2];
  return { off, data: d.slice(4, 4 + n) };
}
export interface Rssi { raw: number; noise: number; glitch: number }
export function decodeRssi(d: Uint8Array): Rssi {
  return { raw: (d[0] | (d[1] << 8)) & 0x1ff, noise: d[2] & 0x7f, glitch: d[3] };
}
export function decodeBatt(d: Uint8Array): { volts: number } {
  return { volts: (d[0] | (d[1] << 8)) / 100 };
}
export function decodeReg(d: Uint8Array): { reg: number; value: number } {
  return { reg: d[0], value: d[1] | (d[2] << 8) };
}

export interface PttReply { status: number; active: boolean; transmitting: boolean }
export function decodePtt(d: Uint8Array): PttReply {
  return { status: d[0], active: !!d[1], transmitting: !!d[2] };
}
export const PTT_REFUSED = ["", "the radio is in one-push PTT mode (turn PTT session off)", "a programming session is active (wait 6 s after reading memory)", "the radio isn't on its main screen (leave the menu)"];

export interface RadioStatus {
  transmitting: boolean;
  squelchOpen: boolean;
  powerSave: boolean;
  vfo: number;
  channel: number; // 0-based; ≥ 1024 means a VFO (frequency mode)
  rxHz: number;
  txHz: number;
  rxTone: string;
  txTone: string;
  pttSession: boolean;
  mainScreen: boolean;
  remotePtt: boolean;
}
/** FUNCTION_* order in functions.h: FOREGROUND, TRANSMIT, MONITOR, INCOMING, RECEIVE, POWER_SAVE, BAND_SCOPE. */
export function decodeStatus(d: Uint8Array): RadioStatus {
  const v = new DataView(d.buffer, d.byteOffset, d.length);
  return {
    transmitting: d[0] === 1,
    squelchOpen: d[0] === 2 || d[0] === 3,
    powerSave: d[0] === 5,
    vfo: d[1],
    channel: v.getUint16(2, true),
    rxHz: v.getUint32(4, true) * 10,
    txHz: v.getUint32(8, true) * 10,
    rxTone: toneLabel(d[12], d[13]),
    txTone: toneLabel(d[14], d[15]),
    pttSession: !!d[16],
    mainScreen: d[17] === 0,
    remotePtt: !!d[18],
  };
}

/**
 * Sub-audible tone the BK4819 detected (driver/bk4819.c GetCxCSSScanResult):
 * REG_69 bit 15 clear → DCS present; else REG_68 bit 15 clear → CTCSS, frequency = (REG_68 & 0x1FFF) × 0.4843 Hz.
 */
export function decodeTone(r68: number, r69: number): { kind: "ctcss"; hz: number; label: string } | { kind: "dcs" } | null {
  if ((r69 & 0x8000) === 0) return { kind: "dcs" };
  if ((r68 & 0x8000) === 0) {
    const hz = ((r68 & 0x1fff) * 4843) / 100000;
    let best = -1, err = Infinity;
    CTCSS.forEach((t, i) => { const e = Math.abs(t / 10 - hz); if (e < err) { err = e; best = i; } });
    if (best < 0 || err > Math.max(1.5, hz * 0.015)) return null;
    return { kind: "ctcss", hz, label: (CTCSS[best] / 10).toFixed(1) };
  }
  return null;
}

// ── levels and bands ──────────────────────────────────────────

/** Lower edges of the firmware's 7 bands (frequencies.c, expanded RX). Index = band. */
export const BAND_LOWER_HZ = [18e6, 108e6, 137e6, 174e6, 350e6, 400e6, 470e6];
export const BAND_NAMES = ["18–108", "108–137", "137–174", "174–350", "350–400", "400–470", "470–1300"];
export function bandOf(hz: number): number {
  for (let b = BAND_LOWER_HZ.length - 1; b >= 0; b--) if (hz >= BAND_LOWER_HZ[b]) return b;
  return 0;
}
/** RSSI register → dBm, as the firmware shows it: raw/2 − 160 + per-band correction. */
export function rssiToDbm(raw: number, hz: number, corr: number[] = []): number {
  return raw / 2 - 160 + (corr[bandOf(hz)] ?? 0);
}
export function decodeDbmCorr(b: Uint8Array): number[] {
  return Array.from(b.slice(0, 7), (x) => { const v = (x << 24) >> 24; return v >= -64 && v <= 64 ? v : 0; });
}

/** Register writes that retune the receiver to `hz` (spectrum.c SetF). `ctrl` is the saved REG_30 value. */
export function tuneWrites(hz: number, gpio: number, ctrl: number): [number, number][] {
  const f = Math.round(hz / 10) >>> 0;
  const vhf = hz < VHF_UHF_SPLIT_HZ;
  const g = (gpio & ~(GPIO_VHF_LNA | GPIO_UHF_LNA)) | (vhf ? GPIO_VHF_LNA : GPIO_UHF_LNA);
  return [[REG.FREQ_LO, f & 0xffff], [REG.FREQ_HI, (f >>> 16) & 0xffff], [REG.GPIO, g], [REG.CTRL, 0], [REG.CTRL, ctrl]];
}
export function regsToHz(lo: number, hi: number): number {
  return ((hi << 16) | lo) * 10;
}

// ── channels ──────────────────────────────────────────────────

export const CTCSS = [670, 693, 719, 744, 770, 797, 825, 854, 885, 915, 948, 974, 1000, 1035, 1072, 1109, 1148, 1188, 1230, 1273, 1318, 1365, 1413, 1462, 1500, 1523, 1567, 1598, 1622, 1655, 1679, 1713, 1738, 1773, 1799, 1835, 1862, 1899, 1928, 1966, 1995, 2035, 2065, 2107, 2181, 2257, 2291, 2336, 2418, 2503];
export const DCS = [0o23, 0o25, 0o26, 0o31, 0o32, 0o36, 0o43, 0o47, 0o51, 0o53, 0o54, 0o65, 0o71, 0o72, 0o73, 0o74, 0o114, 0o115, 0o116, 0o122, 0o125, 0o131, 0o132, 0o134, 0o143, 0o145, 0o152, 0o155, 0o156, 0o162, 0o165, 0o172, 0o174, 0o205, 0o212, 0o223, 0o225, 0o226, 0o243, 0o244, 0o245, 0o246, 0o251, 0o252, 0o255, 0o261, 0o263, 0o265, 0o266, 0o271, 0o274, 0o306, 0o311, 0o315, 0o325, 0o331, 0o332, 0o343, 0o346, 0o351, 0o356, 0o364, 0o365, 0o371, 0o411, 0o412, 0o413, 0o423, 0o431, 0o432, 0o445, 0o446, 0o452, 0o454, 0o455, 0o462, 0o464, 0o465, 0o466, 0o503, 0o506, 0o516, 0o523, 0o526, 0o532, 0o546, 0o565, 0o606, 0o612, 0o624, 0o627, 0o631, 0o632, 0o654, 0o662, 0o664, 0o703, 0o712, 0o723, 0o731, 0o732, 0o734, 0o743, 0o754];
export const MODS = ["FM", "AM", "USB"];
export const STEPS_HZ = [2500, 5000, 6250, 10000, 12500, 25000, 8330];

export interface Channel {
  index: number; // 0-based slot
  rxHz: number;
  offsetHz: number;
  shift: 0 | 1 | 2; // none / + / −
  mod: number;
  narrow: boolean;
  power: number;
  txLock: boolean;
  rxTone: string;
  txTone: string;
  step: number;
  name: string;
  scanlist: number;
  band: number;
}

export function toneLabel(type: number, code: number): string {
  if (type === 1) return CTCSS[code] ? (CTCSS[code] / 10).toFixed(1) : "";
  if (type === 2 || type === 3) return DCS[code] !== undefined ? `D${DCS[code].toString(8).padStart(3, "0")}${type === 3 ? "I" : "N"}` : "";
  return "";
}

/** True when a 16-byte record holds no channel. */
export function isEmptyRecord(rec: Uint8Array, attr?: number): boolean {
  const f = (rec[0] | (rec[1] << 8) | (rec[2] << 16) | (rec[3] << 24)) >>> 0;
  if (f === 0xffffffff || f === 0) return true;
  if (attr !== undefined && (attr & 7) === 7) return true;
  return false;
}

export function decodeChannel(index: number, rec: Uint8Array, nameRec?: Uint8Array, attr = 0): Channel | null {
  if (isEmptyRecord(rec, attr)) return null;
  const v = new DataView(rec.buffer, rec.byteOffset, 16);
  const rxHz = v.getUint32(0, true) * 10;
  if (rxHz < 10e6 || rxHz > 1400e6) return null;
  let name = "";
  if (nameRec) for (let i = 0; i < 10 && nameRec[i] && nameRec[i] !== 0xff; i++) name += String.fromCharCode(nameRec[i]);
  return {
    index,
    rxHz,
    offsetHz: v.getUint32(4, true) * 10,
    shift: (rec[11] & 0x0f) as 0 | 1 | 2,
    mod: rec[11] >> 4,
    narrow: !!(rec[12] & 2),
    power: (rec[12] >> 2) & 7,
    txLock: !!(rec[12] & 0x40),
    rxTone: toneLabel(rec[10] & 0x0f, rec[8]),
    txTone: toneLabel(rec[10] >> 4, rec[9]),
    step: rec[14],
    name: name.trim(),
    scanlist: (attr >> 8) & 0xff,
    band: attr & 7,
  };
}

/** A receive-only channel record (TX locked), for frequencies found by a scan. */
export function encodeRxChannel(hz: number, opts: { am?: boolean; narrow?: boolean; stepHz?: number } = {}): Uint8Array {
  const r = new Uint8Array(16);
  const v = new DataView(r.buffer);
  v.setUint32(0, Math.round(hz / 10), true);
  v.setUint32(4, 0, true);
  r[11] = ((opts.am ? 1 : 0) << 4) | 0; // modulation, no shift
  r[12] = 0x40 | ((opts.narrow ?? true) ? 2 : 0); // TX lock, low power, bandwidth
  const st = STEPS_HZ.indexOf(opts.stepHz ?? 12500);
  r[14] = st >= 0 ? st : 4;
  return r;
}
export function encodeName(name: string): Uint8Array {
  const r = new Uint8Array(16);
  const s = name.replace(/[^\x20-\x7e]/g, "").slice(0, 10);
  for (let i = 0; i < s.length; i++) r[i] = s.charCodeAt(i);
  return r;
}
/** Attribute word for a channel: band in bits 0-2, scan list in bits 8-15. */
export function encodeAttr(hz: number, scanlist = 0): number {
  return (bandOf(hz) & 7) | ((scanlist & 0xff) << 8);
}

export function fmtMHz(hz: number, digits = 5): string {
  return (hz / 1e6).toFixed(digits);
}
