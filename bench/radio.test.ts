// HT tab: UV-K5 protocol, Web Serial driver and scan engine against an emulated
// F4HWN V3 radio (bench/k5emu.ts).
import { K5Emu } from "./k5emu.js";
import { K5Radio } from "../src/radio/k5link.js";
import { FrameParser, buildFrame, crc16xmodem, decodeChannel, encodeRxChannel, rssiToDbm, tuneWrites, xorKey, bandOf, radioCanReceive } from "../src/radio/k5proto.js";
import { ScanStats, SweepCollector, chirpCsv, eventsCsv, expandRange, noiseFloor, parseFreqList, runScan, signalsCsv, sweepRanges, type ScanPlan } from "../src/radio/scan.js";
import { repeaterCsv, tailLength, testRepeater, type RepeaterIo } from "../src/radio/repeater.js";
import { decodeTone } from "../src/radio/k5proto.js";

declare const process: { exit(code: number): never };
let failures = 0;
function check(name: string, cond: boolean, detail?: any) {
  console.log(`${cond ? "✓" : "✗"} ${name}${!cond && detail !== undefined ? " — " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
}
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

async function main() {
  // ── protocol ──
  check("CRC-16/XMODEM check value", crc16xmodem(new TextEncoder().encode("123456789")) === 0x31c3);
  const f = buildFrame(0x0514, new Uint8Array([1, 2, 3, 4]));
  check("frame header/footer", f[0] === 0xab && f[1] === 0xcd && f[2] === 8 && f[3] === 0 && f[f.length - 2] === 0xdc && f[f.length - 1] === 0xba && f.length === 16);
  const clear = xorKey(f.subarray(4, 14));
  check("payload id + size + CRC", clear[0] === 0x14 && clear[1] === 0x05 && clear[2] === 4 && (clear[8] | (clear[9] << 8)) === crc16xmodem(clear, 0, 8));
  const p = new FrameParser();
  const junk = new Uint8Array([0x55, 0xaa, 0x01, 0xab]);
  const rep = new Uint8Array([0xab, 0xcd, 6, 0, ...xorKey(new Uint8Array([0x28, 0x05, 2, 0, 0x34, 0x12])), 0, 0, 0xdc, 0xba]);
  const got = [...p.push(junk), ...p.push(rep.slice(0, 7)), ...p.push(rep.slice(7))];
  check("parser skips junk and joins split frames", got.length === 1 && got[0].id === 0x0528 && got[0].data[0] === 0x34 && got[0].data[1] === 0x12, got);
  check("RSSI → dBm (raw/2 − 160 + correction)", rssiToDbm(100, 145e6, [0, 0, -3]) === -113);
  check("bands", bandOf(145e6) === 2 && bandOf(435e6) === 5 && bandOf(120e6) === 1 && bandOf(900e6) === 6);
  check("630–840 MHz receive gap", radioCanReceive(446e6) && !radioCanReceive(700e6) && radioCanReceive(900e6));
  const tw = tuneWrites(433.5e6, 0x44, 0xbff1);
  check("tune writes: freq ×10 Hz, UHF LNA, RX restart", tw[0][1] === (43350000 & 0xffff) && tw[1][1] === 43350000 >>> 16 && tw[2][1] === 0x48 && tw[3][1] === 0 && tw[4][1] === 0xbff1, tw);
  const rx = encodeRxChannel(118.1e6, { am: true, narrow: false, stepHz: 25000 });
  const dc = decodeChannel(5, rx, undefined, 1);
  check("RX channel record: AM, wide, TX locked, 25 kHz step", !!dc && dc.rxHz === 118.1e6 && dc.mod === 1 && !dc.narrow && dc.txLock && dc.step === 5, dc);

  // ── memory-only firmware (stock Fusion) ──
  {
    const emu = new K5Emu({ dbmCorr: [0, 0, -2, 0, 0, 1, 0] });
    emu.setChannel(0, 145.5e6, "CALL", { scanlist: 1, narrow: true });
    emu.setChannel(1, 438.5e6, "RPT", { band: 5, scanlist: 3 });
    emu.setChannel(3, 156.8e6, "CH16");
    const r = new K5Radio(emu as any);
    await r.open();
    const h = await r.connect();
    check("hello: firmware version", h.version === "F4HWN v7.0.0", h);
    const caps = await r.probe();
    check("stock firmware: no RSSI, no registers", !caps.rssi && !caps.regs && !caps.batt, caps);
    const corr = await r.readDbmCorr();
    check("band corrections read from 0xA0B9", corr[2] === -2 && corr[5] === 1, corr);
    const ch = await r.readChannels(8);
    check("channels decoded from V3 map (0x0000 / 0x4000 / 0x8000)", ch.length === 3 && ch[0].name === "CALL" && ch[0].rxHz === 145.5e6 && ch[0].narrow && ch[1].scanlist === 3 && ch[2].index === 3, ch);
    let threw = false;
    try { await r.tune(145e6); } catch { threw = true; }
    check("tuning refused without register access", threw);
    const slots = await r.addRxChannels([{ hz: 146.52e6, name: "FOUND1" }, { hz: 118.1e6, name: "AIR", am: true }]);
    check("stored in first empty slots, used ones untouched", slots.join() === "2,4", slots);
    const after = await r.readChannels(8);
    const s2 = after.find((c) => c.index === 2), s4 = after.find((c) => c.index === 4);
    check("stored channels: TX locked, names, AM, attributes", !!s2 && s2.name === "FOUND1" && s2.txLock && s2.band === 2 && !!s4 && s4.mod === 1 && s4.band === 1 && after.find((c) => c.index === 0)?.name === "CALL", after);
    check("no CRC errors on the radio side", emu.badCrc === 0);
    await r.close();
  }

  // ── live-control firmware (WebRx build) ──
  const sky = (hz: number) => (Math.abs(hz - 145.5e6) < 3e3 ? -80 : Math.abs(hz - 145.725e6) < 3e3 ? -95 : Math.abs(hz - 433.5e6) < 3e3 ? -70 : -200);
  const emu = new K5Emu({ extraUart: true, bkRegs: true, sky, floorDbm: -124 });
  const r = new K5Radio(emu as any);
  r.writeGapMs = 0;
  await r.open();
  await r.connect();
  const caps = await r.probe();
  check("WebRx firmware: RSSI, registers, battery", caps.rssi && caps.regs && caps.batt, caps);
  check("battery volts", near((await r.battery()) ?? 0, 6.66, 0.01));
  check("current frequency from REG_38/39", (await r.currentHz()) === 145.5e6);
  const lv = await r.measure(145.725e6, 0, 2);
  check("measure: tuned and read −95 dBm", emu.tunedHz() === 145.725e6 && near(lv.dbm, -95, 0.6), lv);
  await r.measure(433.5e6, 0, 1);
  check("UHF tune switches the LNA path", (emu.regs[0x33] & 0x0c) === 0x08 && emu.tunedHz() === 433.5e6);
  const l2 = await r.rssi();
  check("UHF signal read with the right LNA", near(l2.dbm, -70, 0.6), l2);
  await r.restore();
  check("restore puts frequency, LNA and REG_30 back", emu.tunedHz() === 145.5e6 && emu.regs[0x33] === 0x44 && emu.regs[0x30] === 0xbff1);

  // ── scan engine with the radio ──
  const freqs = expandRange(145.4e6, 145.8e6, 12.5e3);
  check("expandRange 145.4–145.8 @12.5k", freqs.length === 33 && freqs[0] === 145.4e6 && freqs[32] === 145.8e6);
  const plan: ScanPlan = { name: "t", source: "radio", freqs, stepHz: 12.5e3, chBwHz: 12.5e3, settleMs: 0, samples: 1, passes: 3, threshold: { kind: "floor", dbm: -110, marginDb: 10 }, holdOnHit: 1 };
  const ac = new AbortController();
  let passes = 0;
  const st = await runScan(plan, { radio: async (hz) => (await r.measure(hz, 0, 1)).dbm }, { onPass: () => passes++ }, ac.signal);
  const sig = st.signals();
  check("radio scan: 3 passes", passes === 3 && st.passes.length === 3);
  check("radio scan finds 145.500 and 145.725, nothing else", sig.length === 2 && sig.some((s) => s.hz === 145.5e6) && sig.some((s) => s.hz === 145.725e6), sig.map((s) => s.hz));
  check("occupancy 100 %, floor ≈ −124", sig.every((s) => s.occupancy === 1) && near(st.passes[0].floorRadio, -124, 1), st.passes[0]);
  check("strongest first", sig[0].hz === 145.5e6 && near(sig[0].peakRadio, -80, 0.6));
  check("radio is restored after a scan", (await r.restore(), emu.tunedHz() === 145.5e6));
  const csv = signalsCsv(st, { test: "t" });
  check("signals CSV", csv.includes("# test: t") && csv.split("\n").filter((l) => /^145\.5/.test(l)).length === 1, csv);
  const chirp = chirpCsv(sig, 12.5e3, 12.5e3);
  check("CHIRP CSV: header + 2 rows, NFM", chirp.trim().split("\n").length === 3 && chirp.includes(",145.500000,") && chirp.includes(",NFM,"), chirp);

  // abort mid-pass doesn't count a partial pass
  const ac2 = new AbortController();
  const st2 = await runScan({ ...plan, passes: 0 }, { radio: async (hz) => { if (hz > 145.6e6) ac2.abort(); return (await r.measure(hz, 0, 1)).dbm; } }, {}, ac2.signal);
  check("stopping mid-pass keeps no partial pass", st2.passes.length === 0);

  // ── SDR collector and both-mode cross calibration ──
  const col = new SweepCollector([145.5e6, 145.725e6, 146e6], 12.5e3);
  const bins = 4000, binHz = 500;
  const db = new Float32Array(bins).fill(-60);
  db[Math.round((145.5e6 - 145e6) / binHz)] = -20;
  db[Math.round((145.725e6 - 145e6) / binHz)] = -35;
  col.add({ startHz: 145e6, binHz, db });
  check("collector: peak per channel", col.level(145.5e6) === -20 && col.level(145.725e6) === -35 && col.level(146e6) === -60);
  check("collector coverage", col.coverage() === 1);
  col.reset();
  check("collector reset", Number.isNaN(col.level(145.5e6)) && col.coverage() === 0);
  check("sweepRanges merges close frequencies", JSON.stringify(sweepRanges([145.5e6, 145.7e6, 433.5e6], 100e3)) === JSON.stringify([[145.4, 145.8], [433.4, 433.6]]));
  const sdrLevel = (hz: number) => (sky(hz) > -150 ? sky(hz) + 60 : -64); // SDR reads dBFS, 60 dB above dBm
  const st3 = await runScan({ ...plan, source: "both", passes: 1 }, { radio: async (hz) => (await r.measure(hz, 0, 1)).dbm, sdr: (hz) => sdrLevel(hz) }, {}, new AbortController().signal);
  const cc = st3.crossCal();
  check("both: radio − SDR offset ≈ −60 dB", !!cc && near(cc.offsetDb, -60, 1), cc);
  const st4 = await runScan({ ...plan, source: "sdr", passes: 1, threshold: { kind: "abs", dbm: -50, marginDb: 0 } }, { sdr: (hz) => sdrLevel(hz) }, {}, new AbortController().signal);
  check("SDR-only scan with an absolute threshold", st4.signals().map((s) => s.hz).sort().join() === [145.5e6, 145.725e6].join(), st4.signals());
  check("noise floor = 20th percentile", noiseFloor([-120, -121, -119, -80, -122, -118, -60, -120, -121, -119]) === -121);

  // channel-list plan keeps labels and doesn't merge labelled neighbours
  const ls = new ScanStats({ ...plan, freqs: [145.5e6, 145.5125e6], labels: { [145.5e6]: "A", [145.5125e6]: "B" } });
  ls.addPass([{ hz: 145.5e6, radio: -80, t: 1 }, { hz: 145.5125e6, radio: -82, t: 1 }, ...Array.from({ length: 8 }, (_, i) => ({ hz: 1e9 + i, radio: -124, t: 1 }))], 10);
  check("labelled channels stay separate", ls.signals().length === 2);

  check("radio saw no corrupted frames", emu.badCrc === 0);
  await r.close();

  // ── any frequency: typed lists ──
  const fl = parseFreqList("145.5 Calling\n145500000\n433,92 MHz LPD\n# comment\n446.00625-446.03125/12.5\nabc\n9000", 12500);
  check("frequency list: MHz, Hz, labels, ranges, duplicates", fl.freqs.join() === [145.5e6, 433.92e6, 446.00625e6, 446.01875e6, 446.03125e6, 9000e6].filter((f) => f <= 6e9).join() && fl.labels[145.5e6] === "Calling" && fl.labels[433.92e6] === "LPD", fl);
  check("frequency list: bad lines reported", fl.errors.length === 2, fl.errors);

  // ── activity log ──
  const ap: ScanPlan = { ...plan, freqs: [145.5e6, 145.6e6, ...Array.from({ length: 8 }, (_, i) => 150e6 + i * 1e6)], passes: 0 };
  const as = new ScanStats(ap);
  const on = [[1, 0], [1, 0], [0, 1], [1, 1], [0, 0]];
  on.forEach(([a, b], k) => as.addPass(ap.freqs.map((hz) => ({ hz, t: 1000 * (k + 1), radio: hz === 145.5e6 ? (a ? -80 : -124) : hz === 145.6e6 ? (b ? -90 : -124) : -124, tone: hz === 145.5e6 && a ? "88.5" : undefined })), 1000));
  const e1 = as.eventsFor(145.5e6), e2 = as.eventsFor(145.6e6);
  check("activity: two transmissions on 145.500, lengths 2 s and 1 s", e1.length === 2 && e1[0].start === 1000 && e1[0].end === 3000 && e1[1].start === 4000 && e1[1].end === 5000 && e1[0].tone === "88.5", e1);
  check("activity: one transmission on 145.600", e2.length === 1 && e2[0].end === 5000 && e2[0].peak === -90, e2);
  const sg = as.signals().find((x) => x.hz === 145.5e6)!;
  check("signal: transmissions, air time, tone", sg.events === 2 && sg.airtimeMs === 3000 && sg.tone === "88.5", sg);
  check("activity CSV", eventsCsv(as).split("\n").filter(Boolean).length === 4);

  // ── tone decoding ──
  check("CTCSS 88.5 Hz decoded from REG_68", decodeTone(Math.round((885 * 10000) / 4843), 0x8000)?.["label" as never] === "88.5");
  check("DCS flagged from REG_69", decodeTone(0x8000, 0x0123)?.kind === "dcs");
  check("no tone", decodeTone(0x8000, 0x8000) === null);
  check("tail length with a short dropout", tailLength([{ ms: 20, dbm: -70 }, { ms: 500, dbm: -70 }, { ms: 600, dbm: -120 }, { ms: 700, dbm: -70 }, { ms: 1000, dbm: -120 }, { ms: 1400, dbm: -120 }], -110).ms === 700);

  await remoteTests();
}

async function remoteTests() {
  const emu = new K5Emu({
    extraUart: true, bkRegs: true, remote: true, floorDbm: -122,
    repeaters: [
      { out: 145.65e6, inp: 145.05e6, needTone: 885, hangMs: 1500, dbm: -75, outTone: 1000 },
      { out: 438.65e6, inp: 431.05e6, hangMs: 0, dbm: -80 },
    ],
    sky: (hz) => (Math.abs(hz - 145.775e6) < 3e3 ? -85 : -200), // someone talking on this repeater's output
  });
  emu.setRepeaterChannel(0, 145.65e6, 0.6e6, true, "RPT TONE", 8); // 88.5
  emu.setRepeaterChannel(1, 145.65e6, 0.6e6, true, "RPT NOTONE");
  emu.setRepeaterChannel(2, 145.775e6, 0.6e6, true, "BUSY");
  emu.setRepeaterChannel(3, 438.65e6, 7.6e6, true, "UHF");
  const r = new K5Radio(emu as any);
  r.writeGapMs = 0;
  await r.open();
  await r.connect();
  const caps = await r.probe();
  check("webRx firmware: remote PTT / select / status", caps.remote, caps);
  await new Promise((res) => setTimeout(res, 20));
  const s0 = await r.selectChannel(0);
  check("select channel 1: RX 145.650, TX 145.050, tone 88.5", s0.channel === 0 && s0.rxHz === 145.65e6 && s0.txHz === 145.05e6 && s0.txTone === "88.5", s0);
  let threw = false;
  try { await r.selectChannel(900); } catch { threw = true; }
  check("selecting an empty channel is refused", threw);

  // dead-man: one PTT command and nothing after → radio unkeys by itself
  await r.ptt(true, 3);
  const was = emu.transmitting;
  await new Promise((res) => setTimeout(res, 450));
  check("dead-man: unkeys ~300 ms after the last refresh", was && !emu.transmitting);
  emu.transmissions.length = 0;

  const io: RepeaterIo = {
    status: () => r.status(), rssi: async () => (await r.rssi()).dbm,
    keyFor: (ms, tick, ab) => r.keyFor(ms, tick, ab), tone: () => r.tone(),
    sdrPeak: (hz) => ({ db: emu.sdrAt(hz), hz: hz + (Math.abs(hz - emu.txHz) < 6e3 ? 450 : 0) }),
    fix: () => ({ lat: -33.46, lon: 18.73 }),
  };
  const o = { txMs: 600, lbtMs: 400, listenMs: 2500, marginDb: 10, busyMarginDb: 10 };
  const a = await testRepeater(io, o, { name: "RPT TONE", callsign: "ZS1TEST" });
  check("repeater with the right tone: answered", a.verdict === "answered", a);
  check("hang time ≈ 1.5 s, output tone 100.0 heard", a.tailMs > 1200 && a.tailMs < 1900 && a.toneHeard === "100.0", { tail: a.tailMs, tone: a.toneHeard });
  check("SDR saw the output come up during TX, and our TX error +450 Hz", a.sdrOutputRise > 30 && a.sdrInputErrHz === 450, a);
  check("one transmission, about 600 ms, on the input", emu.transmissions.length === 1 && emu.transmissions[0].hz === 145.05e6 && emu.transmissions[0].end - emu.transmissions[0].start >= 550 && emu.transmissions[0].end - emu.transmissions[0].start < 1100, emu.transmissions);
  await new Promise((res) => setTimeout(res, 1600));

  await r.selectChannel(1);
  const b = await testRepeater(io, o, { name: "RPT NOTONE", callsign: "ZS1TEST" });
  check("same repeater without a tone: no answer, tone hint", b.verdict === "no-answer" && /tone/.test(b.note), b);

  await r.selectChannel(2);
  const n0 = emu.transmissions.length;
  const c = await testRepeater(io, o, { name: "BUSY", callsign: "ZS1TEST" });
  check("busy output: skipped, nothing transmitted", c.verdict === "busy" && emu.transmissions.length === n0, c);

  await r.selectChannel(3);
  const d = await testRepeater(io, { ...o, listenMs: 1500 }, { name: "UHF", callsign: "ZS1TEST" });
  check("repeater with no hang: answered from the SDR alone", d.verdict === "answered" && d.tailMs === 0 && d.sdrOutputRise > 30, d);
  const d2 = await testRepeater({ ...io, sdrPeak: undefined }, { ...o, listenMs: 1500 }, { name: "UHF", callsign: "ZS1TEST" });
  check("…and without an SDR it reads as no answer", d2.verdict === "no-answer", d2);

  const csv = repeaterCsv([a, b, c, d]);
  check("transmission log CSV: callsign, verdicts, position", csv.split("\n").filter(Boolean).length === 5 && csv.includes("ZS1TEST") && csv.includes(",busy,") && csv.includes("-33.460000"), csv);
  check("no stuck transmitter", !emu.transmitting && emu.transmissions.every((t) => t.end > 0));
  await r.close();

  const ps = new K5Emu({ extraUart: true, bkRegs: true, remote: true, pttSession: true });
  const r2 = new K5Radio(ps as any);
  await r2.open(); await r2.connect(); await r2.probe();
  const e = await testRepeater({ status: () => r2.status(), rssi: async () => (await r2.rssi()).dbm, keyFor: (ms, t, ab) => r2.keyFor(ms, t, ab) }, o, { name: "", callsign: "ZS1TEST" });
  check("one-push PTT mode: refused, reported", e.verdict === "no-tx" && /one-push/.test(e.note), e);
  await r2.close();
}

main().then(() => {
  if (failures) { console.log(`${failures} failure(s)`); process.exit(1); }
  console.log("All radio tests passed.");
});
