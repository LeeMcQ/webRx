# Radio Receiver

An application to listen to radio transmissions from your browser using a cheap USB digital TV tuner.

Try it out at [radio.ea1iti.es](https://radio.ea1iti.es).

## What is this

Radio Receiver is an HTML5 webpage that uses an USB digital TV receiver to capture radio signals, demodulates them in the browser, and plays the demodulated audio through your computer's speakers or headphones. This is called SDR (Software-Defined Radio), because all the radio signal processing is done by software running in the computer instead of purpose-built hardware.

## webRx additions

This fork adds a Rust/WebAssembly DSP core, HackRF support, GPS, an RF monitoring dashboard and full PWA support on top of the original receiver.

### Rust/WebAssembly DSP core (`dsp-rs/`)

The hottest parts of the signal chain (FIR filters, FIR decimators and the FFT) run in Rust compiled to WebAssembly with SIMD. They are swapped in at build time for the matching `@jtarrio/signals` modules with identical behaviour (`build_dsp_plugin.mjs`, `src/dsp/shims/`); if WASM can't load, the original JavaScript is used automatically. The engine can be turned off in Settings → Performance.

Measured with `npm run bench:dsp` (Node 22, same input to both engines, outputs match to ~1e-6):

| Workload | JavaScript | Rust/WASM | Speed-up |
| --- | --- | --- | --- |
| WBFM stereo @ 1.024 Msps (default) | 36% of a core | 9% | ~4× |
| WBFM stereo @ 2.4 Msps (RTL-SDR max) | 44% | 10% | ~4.2× |
| WBFM stereo @ 10 Msps (HackRF) | 48% | 17% | ~2.8× |
| NBFM / AM @ 1.024 Msps | 6–7% | 1.3–1.4% | ~4.5× |
| Spectrum FFT 2048–131072 | — | — | 1.6–1.9× |
| Monitor spectrum, one HackRF USB transfer | 4.9 s (old O(N²) DFT) | 0.6 ms | ~7600× (algorithm + Rust) |

Rebuild the WASM module after changing `dsp-rs/src` (the compiled `apps/radioreceiver/webrx_dsp.wasm` is committed so the web build doesn't need Rust):

```shell
rustup target add wasm32-unknown-unknown
npm run build:wasm          # builds, copies into the app, runs the Rust tests
```

### Supported radios

- **RTL-SDR** (RTL2832U + R820T/R828D), as before. On Windows install the WinUSB driver with Zadig.
- **HackRF One and HackRF Pro** over WebUSB (`src/devices/hackrf.ts`), following the libhackrf protocol: 1 MHz–6 GHz, 2–20 Msps, LNA/VGA gain, optional +14 dB RF amp, antenna power. No driver install on Windows. HackRF Pro is identified by its board ID.
- Settings → Device chooses **Auto**, **RTL-SDR** or **HackRF**. A device you've already authorised reconnects without the picker.

Works in Chrome and Edge on Windows, macOS, Linux, ChromeOS and Android (USB-OTG). iPhone/iPad browsers can't access USB radios.

### GPS

- **Phone / device GPS** through the Geolocation API.
- **G-MOUSE USB GPS** (or any NMEA 0183 serial GPS) through Web Serial on Chrome/Edge desktop, with baud-rate auto-detection (9600/4800/38400/115200), checksum validation and GGA/RMC/GSA/GSV/VTG parsing.

### Compass and live map

- **Compass:** on Android phones the monitor and receiver show which way the phone points (magnetic heading, tilt-compensated), next to the GPS course over ground. It's logged in the CSV as `compass_deg` and `course_deg`. iPhones need a tap on 🧭 Compass to allow motion access.
- **Live map** (monitor): your position with its accuracy circle, a heading cone, the route you've travelled with its distance, and each logged measurement as a dot coloured from weak (blue) to strong (red). Street or satellite base map, follow mode, centre, fit route and clear route. The route is kept between visits.

### RF MMN Monitor (`thesis-view.html`)

Live spectrum with peak hold, waterfall, band detail, level meter and timeline; RTL-SDR or HackRF, or Wi-Fi/cellular quality estimates from the Network Information API. Values are dBFS unless a calibration offset is entered (then dBm). The screen is kept awake while measuring.

The measurement follows the method of the MEng thesis *Cost-effective design for the measurement of man-made noise in the HF band receiver* (L. McQuire, 2021):

- **Measurement bandwidth** (e.g. 150 kHz, Table 4.2): *peak* is the strongest bin inside it, *band mean* the mean power inside it, *spectrum mean* the mean over the whole span (as in the thesis MATLAB tool, Appendix A-2). Left empty, the band is the centre 50 % of the span.
- **Pins by distance — spatial sampling (§3.5).** By default a pin is recorded each time you've travelled 5 m (5/25/100/250 m presets or any distance), not every second, so stops and slow traffic don't pile up samples. Everything measured between pins is averaged per frequency bin (linear power) into the next pin, which carries its own time. Distances use Haversine (Eq 3-2); the Euclidean form of Eq 3-6 can be chosen to reproduce the thesis figures (it reads east–west distances ~20 % long at 33° S). While parked, GPS drift smaller than the fix accuracy doesn't drop pins. Time-based logging is still available.
- **Pre-drive calibration (§3.4, §4.3.1)** — *🎚 Calibrate*: (1) checks the receiver, settings, fixed gain and GPS; (2) receiver noise with the antenna replaced by a 50 Ω dummy load; (3) vehicle noise with the antenna fitted, engine running, air-con, lights and radio on; (4) threshold = vehicle noise floor + guard band (5 dB by default, as in the pilot test §4.3.4). Both spectra are plotted and can be saved as a calibration CSV (like Table 3.5). A calibration applies only to the receiver, frequency, bandwidth, sample rate, gain and offset it was made with; the monitor says when it doesn't match.
- Each pin stores the noise floor, threshold and whether its band mean is above it (`noise_floor_db`, `threshold_db`, `above_threshold`), plus `pin_spacing_m`, `samples_averaged`, `measurement_bw_hz`, `gain_db`. Pins below the threshold are kept, flagged, and shown grey on the live map.

**Recording.** Every record (with GPS position, compass, units and calibration) is saved on the device while you measure (IndexedDB, every few seconds, and straight away when you stop, switch apps or close the page). A reload, crash or a phone that put the page to sleep doesn't lose the recording: it continues where it left off. *＋ New recording* keeps the current one and starts another. *🗺 Open in Map* opens it in the MMN map (in a new tab while measuring, so recording carries on and the map follows it live), *⬇ CSV* saves it as `mmn_<device>_<freq>_<date>_<time>.csv`, and *↗ Share* (phones) sends the CSV to email, Drive, WhatsApp and so on. *Only log when GPS has a fix* skips records without a position.

### MMN map (`map.html`)

The MMN Map Visualizer, now part of the app and working on phones and desktops, online or offline:

- **Opens** the Monitor's saved recordings (listed under *Saved on this device*), CSV files from the file picker or dropped on the map, files opened with the installed app on desktop (*Open with → webRx*), and CSV files shared to webRx from other Android apps.
- **Reads** webRx CSVs and older/other recorders: comma, semicolon or tab separated, decimal commas, quoted fields, headers in any language or none at all. Latitude/longitude columns that were swapped, and southern-hemisphere latitudes saved without the minus sign, are detected and corrected (and the file is marked as corrected).
- **Reads the thesis MATLAB tool's CSV** (no header: longitude, latitude, peak, band mean, spectrum mean, MATLAB datenum) — the hemisphere the tool dropped is restored and the levels line up with webRx recordings.
- **Views:** *Heatmap*; *Pins* — one pin per recorded sample coloured on the jet scale with a dB colour bar, the scatter map of thesis Figs 4.6/4.8 (optionally joined by the route line, or the original red/orange/green/blue steps); *Coverage* — natural-neighbour interpolation as in Figs 4.7/4.9 (or inverse distance), only within a chosen distance of a pin and labelled as calculated, not measured; *Source* — power-weighted centre of the strongest points, with an uncertainty circle.
- **Noise floor (§4.3.4):** shows *Above noise floor* (default), *All pins* or *Below only*, using each pin's calibrated threshold; for older files enter the noise floor and guard band. It reports how many pins fall below — the storage saving of keeping only those above.
- **Timeline** of the level over the drive with the threshold line (as in the thesis Data Viewer); tap it to find the pin.
- **Licensed vs measured coverage (§4.3.5):** enter the transmitter site (licence format such as `18E42 02 / 33S27 55`, or decimal) and the licensed coverage radius. The map draws both and reports the furthest pin above the noise floor, the pins beyond the licensed radius, and the measured coverage area against the licence over the directions actually driven.
- Choose the measurement (peak, band mean, spectrum mean, Power1/Power2…), filter by frequency or device, set the level range, see min/mean/max, route length and time span, and export what's shown as one CSV. *📍 My location* shows where you are.
- Map tiles you've viewed are kept for offline use in the field.

The original stand-alone `map.html` in the repository root still works and links to the new one.

The receiver and the monitor can't use the same SDR at the same time; each page opens it separately.

### HT · Handheld radio (`src/radio/`, `src/apps/monitor/ht.ts`)

A tab for a Quansheng UV-K5 family handheld (UV-K58, UV-K5 V3, UV-K1 — PY32F071 boards) on the programming cable or the radio's USB-C port, through Web Serial (Chrome/Edge on a computer, Chrome on Android).

- **Connect** reads the firmware version, battery and the per-band dBm corrections, and probes which commands the firmware answers.
- **Channels:** reads up to 1024 memory slots (V3 map: records at `0x0000`, names at `0x4000`, attributes at `0x8000`), shows tones and scan lists, exports CSV.
- **Live:** tunes the radio to any frequency in 18–630 / 840–1300 MHz and shows its RSSI in dBm next to the SDR's level at the same frequency. *Give back to radio* restores its own frequency, LNA path and receiver state (also done on disconnect and after every scan).
- **Any frequency:** type or paste frequencies (`145.5`, `145.500 Name`, `144-146`, `446.00625-446.19375/12.5`); one frequency = watch it continuously. Frequencies the radio can't hear (630–840 MHz, above 1300 MHz) can still be scanned with the SDR.
- **Scan test:** a frequency range (presets: 2 m, 70 cm, ICASA VHF talkback, marine, airband, UHF land mobile, PMR446, ISM 433, NOAA), the radio's memory channels (optionally one scan list), or the signals found last time. Measure with the radio, the SDR, or both. Busy = above a fixed dBm level or above the pass's noise floor (20th percentile) by a margin. Settle time, RSSI reads per step and extra reads on a hit are adjustable; passes can be counted or run until stopped. The SDR uses the live SA spectrum when the whole plan fits in its span, otherwise it sweeps (RTL-SDR hops, HackRF sweep mode).
- **Results:** busy % over passes, peak radio dBm and SDR level, last heard, GPS position; adjacent steps of one signal are merged. *Listen* tunes the SDR (AM on airband, NBFM elsewhere), *Radio* tunes the handheld. In *Both* mode the median radio − SDR difference is the offset that makes the SDR read radio-referenced dBm. Export signals CSV, every step CSV, CHIRP CSV, or store the ticked signals in the radio's empty slots as **TX-locked** receive-only channels (used slots are never overwritten; switch the radio off and on to load them).
- **Activity log:** every transmission heard during a test — start, length, peak, tone — plus transmissions and air time per signal. Busy channels with many short transmissions are in active use; a steady carrier is usually a beacon, data or interference.
- **Tones:** on busy channels the radio's BK4819 tone detector reports the CTCSS tone (or that DCS is in use), so you know which tone a channel or repeater uses.
- **Repeater test (transmits):** pick the current channel, one repeater channel, all repeater channels or a scan list. For each: wait out any programming session, listen before transmit (skips a busy channel), key the radio for 0.3–3 s on the channel's input with its tone, then listen on the output: hang time, level and the output CTCSS. With the SDR on SA it also watches the output *during* your transmission (shows the repeater keying up and its delay, even when it has no hang time) and measures your own TX frequency error. Results say *answered*, *no answer* (with a hint when no TX tone is set), *busy, skipped* or *didn't transmit* (TX lock, band limit, one-push PTT). Every transmission is logged with your callsign, time, frequencies, duration and GPS position (CSV). It needs a callsign and a licence confirmation, asks before the first key-up, pauses between channels, and the radio unkeys by itself if the browser stops refreshing PTT.
- **Firmware:** stock F4HWN Fusion only answers memory read/write. Live tuning and RSSI need `ENABLE_EXTRA_UART_CMD` and `ENABLE_UART_RW_BK_REGS` — a Fusion build with those two flags; the repeater test and channel select also need `ENABLE_WEBRX_REMOTE` (remote PTT with a dead-man, channel select, status). The ready-made file, the patch and build steps are in [`firmware/`](firmware/README.md). Before a radio scan turn Dual Watch and Battery Save off and leave the Spectrum screen.
- Scans only receive. Only the repeater test transmits, and only on the radio's own channels, through its normal PTT path (TX lock, band limits and TX timeout still apply).

`npm run test:radio` runs the protocol, driver and scan engine against an emulated V3 radio (`bench/k5emu.ts`).

### Installable app (PWA)

Install from the browser menu (or the Install button). All pages, the WASM core and the icons are cached for offline use, and the app has shortcuts to the Receiver, the Monitor and the Map. Once installed, it appears in Android's share sheet for CSV files and opens `.csv` files on desktop.

### TRACE stations

`trace/` holds TRACE (Timestamped RF Adaptive Calibrated Encoding): a Rust
station that serves one SDR's calibrated spectrum, audio, I/Q, antenna pointing
and GPS-timed bursts to browsers, and the codecs webRx decodes. See
[trace/README.md](trace/README.md); in webRx choose server type **TRACE station**.

### Tests

```shell
npm run bench:dsp       # JS vs WASM speed and output equivalence
npm run test:devices    # HackRF protocol (mock WebUSB), NMEA parsing, G-MOUSE (mock Web Serial)
npm run test:map        # CSV importer: webRx, legacy, thesis MATLAB, European, headerless and broken files; writer round trip
npm run test:sampling   # spatial sampling (§3.5), per-bin averaging, measurement band, calibration
npm run test:coverage   # natural-neighbour / IDW grids, licence site formats, licensed vs measured
npm run test:df         # bearing fit, WMM declination, HackRF sweep grid/counter, DT magnetic→true
npm run test:survey     # RM survey: noise floor, squelch, chunking, worker fallback, upload queue (mock server)
npm run test:remote     # OpenWebRX / UberSDR / KiwiSDR protocol and retry rules
npm run test:trace      # TRACE decoders reproduce the Rust codecs byte for byte
npm run test:radio      # UV-K5 protocol, Web Serial driver, HT scan engine (emulated radio)
npm test                # typecheck + every suite above
cd dsp-rs && cargo test --release
```

GitHub Pages serves the `gh-pages` branch: `npm run deploy` builds in distribution mode (`node ./build.mjs --dist`: minified, no source maps) and publishes `dist/apps/radioreceiver` there. Each build stamps a build id into the page and the service worker loads the app shell network-first, so phones pick up a new version on the next open instead of mixing old cached scripts with new HTML.

## Compatible hardware and software

Radio Receiver was written to work with an RTL-2832U-based DVB-T (European digital TV) USB receiver, with a R820T tuner chip. This hardware configuration is a little dated, but support for newer tuner chips is planned.

## Building

### During development

For a development build served from your computer with live reload:

```shell
$ npm run watch
```

This script should open Radio Receiver on your browser automatically. If it doesn't, check the output and open the URL that it gives you.

Whenever you make changes, they will be compiled and the page will be reloaded automatically.

If you want to build Radio Receiver manually for development, use this command:

```shell
$ npm run build
```

The compiled application is available in the `dist/apps/radioreceiver` directory.

### For release

For a release build:

```shell
$ npm run dist
```

The compiled application is available in the `dist/apps/radioreceiver` directory; you can copy its contents to your webserver.

Note: your website must be served over HTTPS, not HTTP. This is required for WebUSB.

## Acknowledgements

This started as a fork of https://github.com/google/radioreceiver that has been updated to use the HTML5 USB API and modern features, and converted to TypeScript.

Kudos and thanks to the [RTL-SDR project](http://sdr.osmocom.org/trac/wiki/rtl-sdr) for figuring out the magic numbers needed to drive the USB tuner.

If you want to experiment further with Software-Defined Radio and listen to more things using your cheap tuner, you can try [the various programs listed on rtl-sdr.com](http://www.rtl-sdr.com/big-list-rtl-sdr-supported-software/).
