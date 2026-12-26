# ZeroDrift

<p align="center">
  <img src="./assets/logo.svg" alt="ZeroDrift Logo" width="84" height="84">
</p>

**ZeroDrift** is a 100% standalone, zero-telemetry WebHID stick drift analyzer and DualSense NVS calibrator built for modern desktop browsers. It runs locally in Chrome or Edge with zero analytics, no cloud uploads, and no build step required.

---

## Preview

<p align="center">
  <img src="./assets/preview.png" alt="ZeroDrift WebHID DualSense Calibrator Preview" width="900">
</p>

---

## Features

- **Real-Time DualSense Telemetry (`250 Hz` HID)** — Live high-DPI left/right stick vector scopes, raw 8-bit `(0..255)` axis readouts, L2/R2 trigger gauges, battery level, and digital button states.
- **Resting Drift Diagnostics** — 3-second statistical stability sampler measuring center offset (`%` + LSB step grid), micro-noise stability, and intermittent potentiometer contact-fault warnings.
- **Quick Auto-Center** — Hands-off multi-pass convergence engine that automatically brings standard drift (`< 15%`) down to the 8-bit DualSense measurement floor (`0.56%`).
- **Guided 4-Corner Calibration** — Interactive 4-diagonal workflow (`↖ ↗ ↙ ↘`) for heavily offset sticks or newly soldered replacement thumbsticks.
- **Range & Circularity Calibration** — 36-sector outer boundary sweep with turn tracking, reverse-direction detection, circularity RMS calculation, and automatic post-range center verification.
- **NVS Safety Architecture** — Reads hardware NVS lock state (`Locked` / `Unlocked` / `Pending Reboot`), isolates edits in RAM first, prevents flashing known bad/unfinished sessions, and supports permanent EEPROM/NVS commit & soft controller restart.

---

## Requirements

- **Browser:** Desktop Google Chrome or Microsoft Edge (WebHID support required)
- **Controller:** Standard Sony PS5 DualSense (`054C:0CE6`) connected via a **USB-C data cable** *(Bluetooth blocks DualSense NVS calibration commands)*
- **OS Conflicts:** Close Steam, DS4Windows, or PlayStation Accessories if the browser cannot open the HID device

---

## Quick Start (Local)

ZeroDrift uses native ES modules with zero dependencies or build tools. Serve the repository over any local HTTP server:

```bash
python3 -m http.server 8000 --bind 127.0.0.1
```

Then open **`http://127.0.0.1:8000`** in Chrome or Edge and click **Connect DualSense via USB**.

---

## Support My Work

If this project helped you or saved you time, you can support ongoing development and hardware testing:

| 🇮🇳 India | 🌍 International |
| :---: | :---: |
| <a href="https://buymeachai.ezee.li/Edigax"><img src="https://buymeachai.ezee.li/assets/images/buymeachai-button.png" height="44" alt="Buy Me A Chai (India)" /></a> | <a href="https://buymeacoffee.com/amithedigax"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" height="44" alt="Buy Me A Coffee (International)" /></a> |
| **[Buy Me A Chai](https://buymeachai.ezee.li/Edigax)** &mdash; For Indian users | **[Buy Me A Coffee](https://buymeacoffee.com/amithedigax)** &mdash; For International users |

---

## Credits & License

ZeroDrift is released under the [MIT License](./LICENSE).

The DualSense HID protocol and mathematical calibration engine are derived from:
- **[sense-calibrator](https://github.com/martino-vigiani/sense-calibrator)** by Martino Vigiani (MIT License)
- **[dualshock-tools](https://github.com/dualshock-tools/dualshock-tools.github.io)** by the_al (MIT License)

See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for full license notices.
