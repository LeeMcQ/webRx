# F4HWN "WebRx" firmware for the HT tab

`f4hwn.webrx.bin` is F4HWN v7.0.0 **Fusion** for the UV-K5 V3 / UV-K58 / UV-K1 (PY32F071) with three things switched on, so the webRx HT tab can control the radio over the cable or USB-C:

| Flag | Commands | Used for |
| --- | --- | --- |
| `ENABLE_EXTRA_UART_CMD` (upstream) | 0x0527 RSSI, 0x0529 battery | live level, battery |
| `ENABLE_UART_RW_BK_REGS` (upstream) | 0x0601 / 0x0602 BK4819 registers | tuning any frequency, tone detection |
| `ENABLE_WEBRX_REMOTE` (this patch) | 0x0830 PTT, 0x0832 select channel, 0x0834 status | repeater test, channel select |

Built from [armel/uv-k1-k5v3-firmware-custom](https://github.com/armel/uv-k1-k5v3-firmware-custom) at `2e7f5a1` with `f4hwn-webrx.patch` (adds the `WebRx` preset):

```shell
git clone https://github.com/armel/uv-k1-k5v3-firmware-custom && cd uv-k1-k5v3-firmware-custom
git checkout 2e7f5a1 && git apply /path/to/f4hwn-webrx.patch
cmake --preset WebRx && cmake --build --preset WebRx   # → build/WebRx/f4hwn.webrx.bin
```

sha256 `30b2b7132e07b82e7a5116e559171e27873d2f11af5a221345c0a052aba89ecb` · 119 330 B of the 120 832 B application slot.

**Remote PTT** goes through the same code path as the PTT key, so TX lock, band TX limits and the TX timeout all still apply. The host has to refresh it at least every 1 s (webRx refreshes every ~200 ms with a 400 ms hold); if the browser, cable or USB stops, the radio unkeys by itself. It is refused while a programming session is open (6 s after a memory read/write), in one-push PTT mode, and off the main screen. Channel select only happens when the radio is idle on its main screen, not scanning and not transmitting.

Flash it like any F4HWN release (the F4HWN web flasher or its multiboot slot). Keep the stock Fusion file to go back. It has been built and checked against an emulated radio, not yet on hardware: test the first key-ups into a dummy load or on a channel you're licensed for.
