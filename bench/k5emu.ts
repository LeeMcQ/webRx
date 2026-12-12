// Emulated UV-K5 V3 radio for tests and the in-browser check: speaks the
// F4HWN serial protocol the way App/app/uart.c does (CRC checked on input,
// replies obfuscated with an FF FF footer), with a V3 EEPROM map, BK4819
// registers and a configurable "sky" of signals that sets the RSSI register.

import { KEY, crc16xmodem, xorKey } from "../src/radio/k5proto.js";

export interface EmuOpts {
  extraUart?: boolean; // 0x0527 / 0x0529
  bkRegs?: boolean; // 0x0601 / 0x0602
  version?: string;
  /** Signal level in dBm at the antenna for a frequency (Hz); noise floor otherwise. */
  sky?: (hz: number, t: number) => number;
  floorDbm?: number;
  dbmCorr?: number[];
  remote?: boolean; // 0x0830 / 0x0832 / 0x0834 (webRx firmware)
  /** Repeaters: output/input (Hz), tone needed on the input (0.1 Hz, 0 = none), hang time, output level, output tone. */
  repeaters?: { out: number; inp: number; needTone?: number; hangMs: number; dbm: number; outTone?: number }[];
  pttSession?: boolean;
}

export class K5Emu {
  ee = new Uint8Array(0xc000).fill(0xff);
  regs = new Uint16Array(128);
  ts = 0;
  log: { id: number; data: Uint8Array }[] = [];
  regWrites: [number, number][] = [];
  badCrc = 0;
  private rx = new Uint8Array(0);
  private out: ((b: Uint8Array) => void) | null = null;
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  opened = false;
  // radio state for the webRx commands
  channel = 1024; // frequency (VFO) mode until a channel is selected
  txHz = 0;
  txTone = 0; // CTCSS in 0.1 Hz on the current channel, 0 = none
  txUntil = 0; // remote PTT dead-man deadline (ms)
  transmissions: { hz: number; start: number; end: number; tone: number }[] = [];
  private rptKeyedUntil = new Map<number, number>();

  constructor(readonly o: EmuOpts = {}) {
    // radio's own tuning: 145.500 MHz, VHF LNA, RX on
    const f = 14550000;
    this.regs[0x38] = f & 0xffff;
    this.regs[0x39] = f >>> 16;
    this.regs[0x33] = 0x04 | 0x40;
    this.regs[0x30] = 0xbff1;
    this.txHz = 145.5e6;
    const corr = o.dbmCorr ?? [0, 0, 0, 0, 0, 0, 0];
    corr.forEach((v, i) => (this.ee[0xa0b9 + i] = v & 0xff));
    this.readable = new ReadableStream<Uint8Array>({ start: (c) => { this.out = (b) => c.enqueue(b); } });
    this.writable = new WritableStream<Uint8Array>({ write: (chunk) => this.input(chunk) });
  }

  async open() { this.opened = true; }
  async close() { this.opened = false; }
  getInfo() { return { usbVendorId: 0x1a86, usbProductId: 0x7523 }; }

  /** Puts a repeater channel (with shift and tone) in a slot. */
  setRepeaterChannel(slot: number, out: number, offsetHz: number, minus: boolean, name: string, toneIdx = -1) {
    this.setChannel(slot, out, name, { narrow: true });
    const v = new DataView(this.ee.buffer);
    v.setUint32(slot * 16 + 4, Math.round(offsetHz / 10), true);
    this.ee[slot * 16 + 11] = minus ? 2 : 1;
    if (toneIdx >= 0) { this.ee[slot * 16 + 9] = toneIdx; this.ee[slot * 16 + 10] = 1 << 4; }
  }

  applyChannel(ch: number) {
    const v = new DataView(this.ee.buffer);
    const f = v.getUint32(ch * 16, true) * 10, off = v.getUint32(ch * 16 + 4, true) * 10, sh = this.ee[ch * 16 + 11] & 0x0f;
    const tt = this.ee[ch * 16 + 10] >> 4, tc = this.ee[ch * 16 + 9];
    this.channel = ch;
    this.regs[0x38] = (f / 10) & 0xffff;
    this.regs[0x39] = (f / 10) >>> 16;
    this.regs[0x33] = f < 280e6 ? 0x44 : 0x48;
    this.txHz = sh === 1 ? f + off : sh === 2 ? f - off : f;
    this.txTone = tt === 1 ? [670, 693, 719, 744, 770, 797, 825, 854, 885, 915, 948, 974, 1000, 1035][tc] ?? 0 : 0;
  }

  tunedHz() { return ((this.regs[0x39] << 16) | this.regs[0x38]) * 10; }

  /** Puts a channel in a slot the way the firmware stores it. */
  setChannel(slot: number, hz: number, name: string, opts: { scanlist?: number; band?: number; narrow?: boolean; am?: boolean } = {}) {
    const r = new Uint8Array(16);
    new DataView(r.buffer).setUint32(0, Math.round(hz / 10), true);
    r[11] = (opts.am ? 1 : 0) << 4;
    r[12] = opts.narrow ? 2 : 0;
    r[14] = 4;
    this.ee.set(r, slot * 16);
    const n = new Uint8Array(16);
    for (let i = 0; i < Math.min(10, name.length); i++) n[i] = name.charCodeAt(i);
    this.ee.set(n, 0x4000 + slot * 16);
    const a = (opts.band ?? 2) | ((opts.scanlist ?? 0) << 8);
    this.ee[0x8000 + slot * 2] = a & 0xff;
    this.ee[0x8000 + slot * 2 + 1] = a >> 8;
  }

  get transmitting() { return Date.now() < this.txUntil; }

  private tick() {
    // end of a transmission: start the repeater's hang
    const last = this.transmissions[this.transmissions.length - 1];
    if (last && last.end === 0 && !this.transmitting) {
      last.end = Math.min(Date.now(), this.txUntil);
      for (const r of this.o.repeaters ?? []) if (Math.abs(r.inp - last.hz) < 2e3 && (!r.needTone || r.needTone === last.tone)) this.rptKeyedUntil.set(r.out, last.end + r.hangMs);
    }
  }

  private rptOn(hz: number): { dbm: number; outTone?: number } | null {
    this.tick();
    for (const r of this.o.repeaters ?? []) {
      if (Math.abs(r.out - hz) > 3e3) continue;
      const live = this.transmitting && Math.abs(r.inp - this.txHz) < 2e3 && (!r.needTone || r.needTone === this.txTone);
      if (live || Date.now() < (this.rptKeyedUntil.get(r.out) ?? 0)) return { dbm: r.dbm, outTone: r.outTone };
    }
    return null;
  }

  /** What an SDR would see at hz now (for the repeater test). */
  sdrAt(hz: number): number {
    if (this.transmitting && Math.abs(hz - this.txHz) < 6e3) return -10;
    const r = this.rptOn(hz);
    return r ? r.dbm + 60 : -70;
  }

  private rssiRaw(): number {
    const hz = this.tunedHz();
    const rp = this.rptOn(hz);
    const floor = this.o.floorDbm ?? -125;
    const vhfOk = !!(this.regs[0x33] & 0x04) === hz < 280e6; // wrong LNA path → deaf
    let dbm = this.o.sky ? Math.max(floor, this.o.sky(hz, Date.now())) : floor;
    if (rp) dbm = Math.max(dbm, rp.dbm);
    if (!vhfOk) dbm = floor - 20;
    if (this.regs[0x30] === 0) dbm = -160; // receiver off
    const b = this.bandOf(hz);
    const corr = ((this.ee[0xa0b9 + b] << 24) >> 24);
    return Math.max(0, Math.min(511, Math.round((dbm + 160 - corr) * 2)));
  }
  private bandOf(hz: number) {
    const l = [18e6, 108e6, 137e6, 174e6, 350e6, 400e6, 470e6];
    for (let b = 6; b >= 0; b--) if (hz >= l[b]) return b;
    return 0;
  }

  private input(chunk: Uint8Array) {
    const b = new Uint8Array(this.rx.length + chunk.length);
    b.set(this.rx); b.set(chunk, this.rx.length);
    this.rx = b;
    for (;;) {
      let i = 0;
      while (i + 1 < this.rx.length && !(this.rx[i] === 0xab && this.rx[i + 1] === 0xcd)) i++;
      if (i + 8 > this.rx.length) { this.rx = this.rx.slice(i); return; }
      const size = this.rx[i + 2] | (this.rx[i + 3] << 8);
      const end = i + 4 + size + 4;
      if (end > this.rx.length) { this.rx = this.rx.slice(i); return; }
      if (this.rx[end - 2] !== 0xdc || this.rx[end - 1] !== 0xba) { this.rx = this.rx.slice(i + 2); continue; }
      const clear = xorKey(this.rx.subarray(i + 4, i + 4 + size + 2));
      this.rx = this.rx.slice(end);
      const crc = clear[size] | (clear[size + 1] << 8);
      const hdrSize = clear[2] | (clear[3] << 8);
      if (crc16xmodem(clear, 0, size) !== crc || hdrSize > size - 4) { this.badCrc++; continue; }
      const id = clear[0] | (clear[1] << 8);
      this.handle(id, clear.slice(4, 4 + hdrSize));
    }
  }

  private reply(id: number, data: Uint8Array) {
    const body = new Uint8Array(4 + data.length);
    body[0] = id & 0xff; body[1] = id >> 8; body[2] = data.length & 0xff; body[3] = data.length >> 8;
    body.set(data, 4);
    const ob = xorKey(body);
    const f = new Uint8Array(4 + ob.length + 4);
    f[0] = 0xab; f[1] = 0xcd; f[2] = body.length & 0xff; f[3] = body.length >> 8;
    f.set(ob, 4);
    const n = body.length;
    f[4 + n] = KEY[n % 16] ^ 0xff; f[5 + n] = KEY[(n + 1) % 16] ^ 0xff; f[6 + n] = 0xdc; f[7 + n] = 0xba;
    // deliver in two pieces to exercise the parser
    setTimeout(() => { this.out?.(f.slice(0, 5)); this.out?.(f.slice(5)); }, 1);
  }

  private handle(id: number, d: Uint8Array) {
    this.log.push({ id, data: d });
    const dv = new DataView(d.buffer, d.byteOffset, d.length);
    switch (id) {
      case 0x0514: {
        this.ts = dv.getUint32(0, true);
        const r = new Uint8Array(36);
        const v = this.o.version ?? "F4HWN v7.0.0";
        for (let i = 0; i < v.length && i < 16; i++) r[i] = v.charCodeAt(i);
        this.reply(0x0515, r);
        break;
      }
      case 0x051b: {
        const off = dv.getUint16(0, true), n = d[2], ts = dv.getUint32(4, true);
        if (ts !== this.ts || n > 128) return;
        const r = new Uint8Array(4 + n);
        r[0] = off & 0xff; r[1] = off >> 8; r[2] = n;
        r.set(this.ee.subarray(off, off + n), 4);
        this.reply(0x051c, r);
        break;
      }
      case 0x051d: {
        const off = dv.getUint16(0, true), n = d[2], ts = dv.getUint32(4, true);
        if (ts !== this.ts) return;
        for (let i = 0; i < Math.floor(n / 8); i++) this.ee.set(d.subarray(8 + i * 8, 16 + i * 8), off + i * 8);
        this.reply(0x051e, new Uint8Array([off & 0xff, off >> 8]));
        break;
      }
      case 0x0527: {
        if (!this.o.extraUart) return;
        const raw = this.rssiRaw();
        this.reply(0x0528, new Uint8Array([raw & 0xff, raw >> 8, 7, 2]));
        break;
      }
      case 0x0529: {
        if (!this.o.extraUart) return;
        this.reply(0x052a, new Uint8Array([0x9a, 0x02, 0, 0])); // 6.66 V
        break;
      }
      case 0x0830: {
        if (!this.o.remote) return;
        let status = 0;
        if (d[0] === 0) { if (this.transmitting) this.txUntil = Date.now(); this.tick(); }
        else if (this.o.pttSession) status = 1;
        else {
          const hold = Math.max(1, Math.min(10, d[1] || 5)) * 100;
          if (!this.transmitting) this.transmissions.push({ hz: this.txHz, start: Date.now(), end: 0, tone: this.txTone });
          this.txUntil = Date.now() + hold;
        }
        this.reply(0x0831, new Uint8Array([status, this.transmitting ? 1 : 0, this.transmitting ? 1 : 0, 0]));
        break;
      }
      case 0x0832: {
        if (!this.o.remote) return;
        const ch = d[0] | (d[1] << 8);
        const f = new DataView(this.ee.buffer).getUint32(ch * 16, true);
        if (ch >= 1024 || f === 0xffffffff) { this.reply(0x0833, new Uint8Array([1, 0, d[0], d[1]])); break; }
        this.reply(0x0833, new Uint8Array([0, 0, d[0], d[1]]));
        setTimeout(() => this.applyChannel(ch), 30);
        break;
      }
      case 0x0834: {
        if (!this.o.remote) return;
        this.tick();
        const r = new Uint8Array(20);
        const v = new DataView(r.buffer);
        r[0] = this.transmitting ? 1 : this.rssiRaw() / 2 - 160 > -100 ? 3 : 4;
        v.setUint16(2, this.channel, true);
        v.setUint32(4, Math.round(this.tunedHz() / 10), true);
        v.setUint32(8, Math.round(this.txHz / 10), true);
        const ti = this.txTone ? [670, 693, 719, 744, 770, 797, 825, 854, 885, 915, 948, 974, 1000, 1035].indexOf(this.txTone) : -1;
        r[14] = ti >= 0 ? 1 : 0; r[15] = Math.max(0, ti);
        r[16] = this.o.pttSession ? 1 : 0;
        r[18] = this.transmitting ? 1 : 0;
        this.reply(0x0835, r);
        break;
      }
      case 0x0601: {
        if (!this.o.bkRegs) return;
        const reg = d[0];
        let v = reg === 0x67 ? this.rssiRaw() : this.regs[reg];
        if (reg === 0x69) v = 0x8000; // no DCS
        if (reg === 0x68) { const rp = this.rptOn(this.tunedHz()); v = rp?.outTone ? Math.round((rp.outTone * 10000) / 4843) & 0x1fff : 0x8000; }
        this.reply(0x0601, new Uint8Array([reg, v & 0xff, v >> 8]));
        break;
      }
      case 0x0602: {
        if (!this.o.bkRegs) return;
        const reg = d[0], v = d[1] | (d[2] << 8);
        this.regs[reg] = v;
        this.regWrites.push([reg, v]);
        break;
      }
    }
  }
}
