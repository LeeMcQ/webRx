// UV-K5 family radio over Web Serial: the 2-pin Kenwood cable (CH340 etc.)
// or the radio's own USB-C port on V3 boards (both run the same protocol).
//
// One request at a time; replies are matched by id with a timeout. Register
// writes have no reply, so they are paced instead. Live control (RSSI and
// tuning) needs a firmware built with ENABLE_EXTRA_UART_CMD and
// ENABLE_UART_RW_BK_REGS; probe() reports what the radio answers to.

import {
  BAUD, CMD, FrameParser, MAP, REG, Reply,
  battFrame, decodeBatt, decodeDbmCorr, decodeHello, decodeRead, decodeReg, decodeRssi, decodeChannel,
  helloFrame, readFrame, regReadFrame, regWriteFrame, regsToHz, rssiFrame, rssiToDbm, tuneWrites, writeFrame,
  type Channel, type Hello, VHF_UHF_SPLIT_HZ, encodeAttr, encodeName, encodeRxChannel, isEmptyRecord,
  PTT_REFUSED, decodePtt, decodeStatus, decodeTone, pttFrame, selectFrame, statusFrame, type RadioStatus,
} from "./k5proto.js";

/** The parts of a Web Serial port this driver uses (a fake one in tests). */
export interface PortLike {
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  getInfo?(): { usbVendorId?: number; usbProductId?: number };
}

export interface Caps {
  rssi: boolean; // 0x0527
  regs: boolean; // 0x0601 / 0x0602
  batt: boolean; // 0x0529
  remote: boolean; // 0x0830..0x0835 (webRx firmware): PTT, channel select, status
}

export interface LiveLevel { hz: number; dbm: number; raw: number; noise: number; glitch: number; t: number }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function serialSupported(): boolean {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

/** USB ids → a friendly cable name. */
export function cableName(info?: { usbVendorId?: number; usbProductId?: number }): string {
  const v = info?.usbVendorId, p = info?.usbProductId;
  if (v === 0x1a86) return "CH340 cable";
  if (v === 0x0403) return "FTDI cable";
  if (v === 0x067b) return "PL2303 cable";
  if (v === 0x10c4) return "CP210x cable";
  if (v === 0x36b7 || v === 0x0483) return "radio USB-C";
  return v !== undefined ? `USB ${v.toString(16).padStart(4, "0")}:${(p ?? 0).toString(16).padStart(4, "0")}` : "serial port";
}

export class K5Radio {
  hello: Hello | null = null;
  caps: Caps = { rssi: false, regs: false, batt: false, remote: false };
  dbmCorr: number[] = [0, 0, 0, 0, 0, 0, 0];
  /** Register values saved before live tuning, restored by restore(). */
  private saved: { ctrl: number; gpio: number; lo: number; hi: number } | null = null;
  private ctrl = 0;
  private gpio = 0;
  private tunedHz = 0;
  private ts = (Date.now() / 1000) >>> 0;
  private parser = new FrameParser();
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private waiters: { id: number; res: (r: Reply) => void }[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** When the radio last started a programming session (hello / memory access): PTT is refused for 6 s after. */
  private configAt = 0;
  /** Gap after each register write: the radio services one command per main-loop pass. */
  writeGapMs = 4;
  timeoutMs = 600;
  onClose: ((why: string) => void) | null = null;

  constructor(readonly port: PortLike) {}

  get label(): string {
    return cableName(this.port.getInfo?.());
  }

  static async request(): Promise<K5Radio> {
    const serial = (navigator as any).serial;
    const port: PortLike = await serial.requestPort({});
    return new K5Radio(port);
  }

  static async granted(): Promise<PortLike[]> {
    if (!serialSupported()) return [];
    try { return await (navigator as any).serial.getPorts(); } catch { return []; }
  }

  async open(): Promise<void> {
    try {
      await this.port.open({ baudRate: BAUD });
    } catch (e: any) {
      if (!/already open/i.test(String(e?.message))) throw e;
    }
    this.closed = false;
    this.writer = this.port.writable!.getWriter();
    this.reader = this.port.readable!.getReader();
    void this.pump();
  }

  private async pump() {
    const r = this.reader!;
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        if (value) for (const rep of this.parser.push(value)) this.deliver(rep);
      }
    } catch (e: any) {
      if (!this.closed) this.onClose?.(e?.message || "serial port lost");
    }
    if (!this.closed) { this.closed = true; this.onClose?.("serial port closed"); }
  }

  private deliver(rep: Reply) {
    const i = this.waiters.findIndex((w) => w.id === rep.id);
    if (i >= 0) this.waiters.splice(i, 1)[0].res(rep);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.caps.remote) { try { await this.ptt(false); } catch {} }
    try { await this.restore(); } catch {}
    this.closed = true;
    try { await this.reader?.cancel(); } catch {}
    try { this.reader?.releaseLock(); } catch {}
    try { await this.writer?.close(); } catch {}
    try { this.writer?.releaseLock(); } catch {}
    try { await this.port.close(); } catch {}
  }

  get isOpen() { return !this.closed && !!this.writer; }

  /** Serialises every exchange so replies can't be confused. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => {});
    return p;
  }

  private async send(frame: Uint8Array) {
    if (!this.writer) throw new Error("Radio not connected");
    await this.writer.write(frame);
  }

  private exchange(frame: Uint8Array, replyId: number, timeoutMs = this.timeoutMs): Promise<Reply> {
    return this.run(async () => {
      let done = false;
      const p = new Promise<Reply>((res, rej) => {
        const w = { id: replyId, res: (r: Reply) => { done = true; res(r); } };
        this.waiters.push(w);
        setTimeout(() => {
          if (done) return;
          const i = this.waiters.indexOf(w);
          if (i >= 0) this.waiters.splice(i, 1);
          rej(new Error(`no reply 0x${replyId.toString(16).padStart(4, "0")} within ${timeoutMs} ms`));
        }, timeoutMs);
      });
      await this.send(frame);
      return p;
    });
  }

  private fire(frame: Uint8Array): Promise<void> {
    return this.run(async () => {
      await this.send(frame);
      if (this.writeGapMs) await sleep(this.writeGapMs);
    });
  }

  // ── session ─────────────────────────────────────────────────

  async connect(): Promise<Hello> {
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await this.exchange(helloFrame(this.ts), CMD.HELLO_R, 800);
        this.configAt = Date.now();
        this.hello = decodeHello(r.data);
        return this.hello;
      } catch (e) { last = e; await sleep(150); }
    }
    throw new Error(`The radio didn't answer at ${BAUD} baud. Check the cable is fully in, the radio is on, and no other program (CHIRP, UV Studio) has the port. (${(last as Error)?.message ?? ""})`);
  }

  /** Which live-control commands this firmware answers to. */
  async probe(): Promise<Caps> {
    const c: Caps = { rssi: false, regs: false, batt: false, remote: false };
    try { await this.exchange(rssiFrame(), CMD.RSSI_R, 400); c.rssi = true; } catch {}
    try { await this.exchange(regReadFrame(REG.RSSI), CMD.REG_R, 400); c.regs = true; } catch {}
    try { await this.exchange(battFrame(), CMD.BATT_R, 400); c.batt = true; } catch {}
    try { await this.exchange(statusFrame(), CMD.STATUS_R, 400); c.remote = true; } catch {}
    this.caps = c;
    return c;
  }

  async readEeprom(off: number, len: number, onProgress?: (done: number, total: number) => void): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    for (let p = 0; p < len; p += 128) {
      const n = Math.min(128, len - p);
      let r: Reply | null = null;
      for (let a = 0; a < 3 && !r; a++) {
        try { r = await this.exchange(readFrame(off + p, n, this.ts), CMD.READ_R); } catch (e) { if (a === 2) throw e; await this.connect(); }
      }
      this.configAt = Date.now();
      const d = decodeRead(r!.data);
      if (d.off !== off + p) throw new Error(`read returned offset 0x${d.off.toString(16)}, wanted 0x${(off + p).toString(16)}`);
      out.set(d.data.subarray(0, n), p);
      onProgress?.(p + n, len);
    }
    return out;
  }

  /** Writes whole 8-byte pages; reads back and compares. */
  async writeEeprom(off: number, bytes: Uint8Array): Promise<void> {
    for (let p = 0; p < bytes.length; p += 64) {
      const chunk = bytes.subarray(p, Math.min(bytes.length, p + 64));
      const r = await this.exchange(writeFrame(off + p, chunk, this.ts), CMD.WRITE_R, 1500);
      this.configAt = Date.now();
      const got = r.data[0] | (r.data[1] << 8);
      if (got !== off + p) throw new Error(`write ack for 0x${got.toString(16)}, wanted 0x${(off + p).toString(16)}`);
    }
    const back = await this.readEeprom(off, bytes.length);
    for (let i = 0; i < bytes.length; i++) if (back[i] !== bytes[i]) throw new Error(`verify failed at 0x${(off + i).toString(16)}`);
  }

  async readDbmCorr(): Promise<number[]> {
    try { this.dbmCorr = decodeDbmCorr(await this.readEeprom(MAP.DBM_CORR & ~7, 16).then((b) => b.slice(MAP.DBM_CORR & 7))); } catch {}
    return this.dbmCorr;
  }

  async readChannels(count: number, onProgress?: (done: number, total: number) => void): Promise<Channel[]> {
    count = Math.max(1, Math.min(MAP.CH_MAX, count));
    const total = count * 16 * 2 + count * 2;
    let base = 0;
    const prog = (d: number) => onProgress?.(base + d, total);
    const recs = await this.readEeprom(MAP.CH_BASE, count * 16, prog);
    base += count * 16;
    const names = await this.readEeprom(MAP.NAME_BASE, count * 16, prog);
    base += count * 16;
    const attrs = await this.readEeprom(MAP.ATTR_BASE, count * 2, prog);
    const out: Channel[] = [];
    for (let i = 0; i < count; i++) {
      const a = attrs[i * 2] | (attrs[i * 2 + 1] << 8);
      const ch = decodeChannel(i, recs.subarray(i * 16, i * 16 + 16), names.subarray(i * 16, i * 16 + 16), a);
      if (ch) out.push(ch);
    }
    return out;
  }

  /**
   * Stores receive-only (TX-locked) channels in empty slots, never over a used one.
   * Returns the slots written. The radio shows them after it is switched off and on.
   */
  async addRxChannels(items: { hz: number; name: string; am?: boolean; narrow?: boolean; stepHz?: number }[], firstSlot = 0, scanlist = 0): Promise<number[]> {
    if (!items.length) return [];
    const recs = await this.readEeprom(MAP.CH_BASE, MAP.CH_MAX * 16);
    const attrs = await this.readEeprom(MAP.ATTR_BASE, MAP.CH_MAX * 2);
    const slots: number[] = [];
    for (let i = firstSlot; i < MAP.CH_MAX && slots.length < items.length; i++) {
      if (isEmptyRecord(recs.subarray(i * 16, i * 16 + 16), attrs[i * 2] | (attrs[i * 2 + 1] << 8))) slots.push(i);
    }
    if (slots.length < items.length) throw new Error(`Only ${slots.length} empty channel slots left`);
    for (let k = 0; k < items.length; k++) {
      const s = slots[k], it = items[k];
      await this.writeEeprom(MAP.CH_BASE + s * 16, encodeRxChannel(it.hz, it));
      await this.writeEeprom(MAP.NAME_BASE + s * 16, encodeName(it.name));
      const pageOff = MAP.ATTR_BASE + ((s * 2) & ~7);
      const page = await this.readEeprom(pageOff, 8);
      const a = encodeAttr(it.hz, scanlist), at = (s * 2) & 7;
      page[at] = a & 0xff; page[at + 1] = a >> 8;
      await this.writeEeprom(pageOff, page);
    }
    return slots;
  }

  async battery(): Promise<number | null> {
    if (!this.caps.batt) return null;
    try { return decodeBatt((await this.exchange(battFrame(), CMD.BATT_R)).data).volts; } catch { return null; }
  }

  // ── live control (needs the WebRx/Remote firmware build) ─────

  async readReg(reg: number): Promise<number> {
    const r = await this.exchange(regReadFrame(reg), CMD.REG_R);
    const d = decodeReg(r.data);
    if (d.reg !== (reg & 0xff)) throw new Error(`register reply for 0x${d.reg.toString(16)}`);
    return d.value;
  }
  writeReg(reg: number, value: number): Promise<void> {
    return this.fire(regWriteFrame(reg, value));
  }

  /** Frequency the BK4819 is tuned to right now. */
  async currentHz(): Promise<number> {
    const lo = await this.readReg(REG.FREQ_LO), hi = await this.readReg(REG.FREQ_HI);
    return regsToHz(lo, hi);
  }

  /** Saves the radio's own tuning so restore() can put it back. */
  async beginLive(): Promise<void> {
    if (!this.caps.regs) throw new Error("This firmware has no register access (ENABLE_UART_RW_BK_REGS)");
    if (!this.saved) {
      const ctrl = await this.readReg(REG.CTRL), gpio = await this.readReg(REG.GPIO);
      const lo = await this.readReg(REG.FREQ_LO), hi = await this.readReg(REG.FREQ_HI);
      this.saved = { ctrl, gpio, lo, hi };
      this.ctrl = ctrl;
      this.gpio = gpio;
      this.tunedHz = regsToHz(lo, hi);
    }
  }

  get live() { return !!this.saved; }

  async tune(hz: number): Promise<void> {
    await this.beginLive();
    const crossing = (hz < VHF_UHF_SPLIT_HZ) !== (this.tunedHz < VHF_UHF_SPLIT_HZ) || !this.tunedHz;
    const w = tuneWrites(hz, this.gpio, this.ctrl);
    for (const [r, v] of w) {
      if (r === REG.GPIO) { if (!crossing) continue; this.gpio = v; }
      await this.writeReg(r, v);
    }
    this.tunedHz = hz;
  }

  /** Puts back the frequency, LNA path and receiver state the radio had before. */
  async restore(): Promise<void> {
    const s = this.saved;
    if (!s || !this.writer) return;
    this.saved = null;
    for (const [r, v] of [[REG.FREQ_LO, s.lo], [REG.FREQ_HI, s.hi], [REG.GPIO, s.gpio], [REG.CTRL, 0], [REG.CTRL, s.ctrl]] as const) await this.writeReg(r, v);
    this.tunedHz = regsToHz(s.lo, s.hi);
  }

  async rssi(hz = this.tunedHz): Promise<LiveLevel> {
    let raw: number, noise = 0, glitch = 0;
    if (this.caps.rssi) {
      const d = decodeRssi((await this.exchange(rssiFrame(), CMD.RSSI_R)).data);
      raw = d.raw; noise = d.noise; glitch = d.glitch;
    } else if (this.caps.regs) {
      raw = (await this.readReg(REG.RSSI)) & 0x1ff;
    } else throw new Error("This firmware can't report RSSI over the cable");
    return { hz, raw, noise, glitch, dbm: rssiToDbm(raw, hz, this.dbmCorr), t: Date.now() };
  }

  // ── webRx firmware: status, channel select, PTT ─────────────

  async status(): Promise<RadioStatus> {
    if (!this.caps.remote) throw new Error("This firmware has no status command (webRx build)");
    return decodeStatus((await this.exchange(statusFrame(), CMD.STATUS_R)).data);
  }

  /** Switches the radio to memory channel `ch` (0-based) and waits until it is there. */
  async selectChannel(ch: number, timeoutMs = 2500): Promise<RadioStatus> {
    await this.restore();
    const r = await this.exchange(selectFrame(ch), CMD.SELECT_R);
    if (r.data[0] !== 0) throw new Error(`Channel ${ch + 1} is empty or not valid`);
    const t0 = Date.now();
    for (;;) {
      const s = await this.status();
      if (s.channel === ch) { this.tunedHz = s.rxHz; return s; }
      if (Date.now() - t0 > timeoutMs) throw new Error("The radio didn't change channel: leave the menu, stop scanning and release PTT");
      await sleep(60);
    }
  }

  /** One PTT command; the radio unkeys by itself after hold100ms × 100 ms without a refresh. */
  async ptt(on: boolean, hold100ms = 5) {
    const r = decodePtt((await this.exchange(pttFrame(on, hold100ms), CMD.PTT_R)).data);
    if (on && r.status) throw new Error(`The radio refused PTT: ${PTT_REFUSED[r.status] ?? `code ${r.status}`}`);
    return r;
  }

  /**
   * Keys the transmitter for `ms` (hard cap 5 s), refreshing the dead-man every
   * 200 ms, and always releases. `tick` runs between refreshes (e.g. SDR reads).
   * Returns when the radio actually went into transmit (ms after key-down), or null.
   */
  async keyFor(ms: number, tick?: (elapsedMs: number, transmitting: boolean) => void, abort?: AbortSignal): Promise<{ txStartMs: number | null; heldMs: number }> {
    if (!this.caps.remote) throw new Error("This firmware can't key the radio (webRx build)");
    ms = Math.max(100, Math.min(5000, ms));
    await this.restore();
    const wait = this.configAt + 6300 - Date.now();
    if (wait > 0) await sleep(wait); // the radio refuses PTT during a programming session
    const t0 = performance.now();
    let txStart: number | null = null;
    try {
      while (performance.now() - t0 < ms && !abort?.aborted) {
        const r = await this.ptt(true, 4);
        const el = performance.now() - t0;
        if (r.transmitting && txStart === null) txStart = el;
        tick?.(el, r.transmitting);
        if (txStart === null && el > 800) throw new Error("The radio didn't go into transmit: check TX lock, the band's TX limits and the TX timeout");
        await sleep(Math.min(200, Math.max(0, ms - (performance.now() - t0))));
      }
    } finally {
      for (let i = 0; i < 3; i++) { try { await this.ptt(false); break; } catch { await sleep(50); } }
    }
    return { txStartMs: txStart, heldMs: performance.now() - t0 };
  }

  /** Waits until the radio accepts PTT again after a programming session. */
  async pttReady(onWait?: (ms: number) => void): Promise<void> {
    const wait = this.configAt + 6300 - Date.now();
    if (wait > 0) { onWait?.(wait); await sleep(wait); }
  }

  /** Sub-audible tone on the received signal right now, if the BK4819 found one. */
  async tone(): Promise<ReturnType<typeof decodeTone>> {
    if (!this.caps.regs) return null;
    const r69 = await this.readReg(REG.CDC_HI), r68 = await this.readReg(REG.CTC);
    return decodeTone(r68, r69);
  }

  /** Tunes, waits `settleMs`, then reads `samples` RSSI values; returns the strongest. */
  async measure(hz: number, settleMs: number, samples: number, gapMs = 0): Promise<LiveLevel & { mean: number }> {
    await this.tune(hz);
    if (settleMs) await sleep(settleMs);
    let best: LiveLevel | null = null, lin = 0;
    for (let i = 0; i < Math.max(1, samples); i++) {
      const l = await this.rssi(hz);
      lin += Math.pow(10, l.dbm / 10);
      if (!best || l.dbm > best.dbm) best = l;
      if (gapMs && i + 1 < samples) await sleep(gapMs);
    }
    return { ...best!, mean: 10 * Math.log10(lin / Math.max(1, samples)) };
  }
}
