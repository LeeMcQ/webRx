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

  constructor(readonly o: EmuOpts = {}) {
    // radio's own tuning: 145.500 MHz, VHF LNA, RX on
    const f = 14550000;
    this.regs[0x38] = f & 0xffff;
    this.regs[0x39] = f >>> 16;
    this.regs[0x33] = 0x04 | 0x40;
    this.regs[0x30] = 0xbff1;
    const corr = o.dbmCorr ?? [0, 0, 0, 0, 0, 0, 0];
    corr.forEach((v, i) => (this.ee[0xa0b9 + i] = v & 0xff));
    this.readable = new ReadableStream<Uint8Array>({ start: (c) => { this.out = (b) => c.enqueue(b); } });
    this.writable = new WritableStream<Uint8Array>({ write: (chunk) => this.input(chunk) });
  }

  async open() { this.opened = true; }
  async close() { this.opened = false; }
  getInfo() { return { usbVendorId: 0x1a86, usbProductId: 0x7523 }; }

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

  private rssiRaw(): number {
    const hz = this.tunedHz();
    const floor = this.o.floorDbm ?? -125;
    const vhfOk = !!(this.regs[0x33] & 0x04) === hz < 280e6; // wrong LNA path → deaf
    let dbm = this.o.sky ? Math.max(floor, this.o.sky(hz, Date.now())) : floor;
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
      case 0x0601: {
        if (!this.o.bkRegs) return;
        const reg = d[0];
        const v = reg === 0x67 ? this.rssiRaw() : this.regs[reg];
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
