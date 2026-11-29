<div align="center">

# SoundClud

**Zero-compromise `0 dB` Bit-Perfect SoundCloud handoff from your native Chromium UI to TOSLINK Hi-Fi receivers and Denon/Marantz HEOS amplifiers.**

[![Release](https://img.shields.io/github/v/release/Space-Cadet0/SoundClud?style=for-the-badge&label=Download)](https://github.com/Space-Cadet0/SoundClud/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/Space-Cadet0/SoundClud/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/Space-Cadet0/SoundClud/actions)
[![Receiver](https://img.shields.io/badge/Receiver-macOS%2012%2B%20%7C%20Linux-111827?style=for-the-badge)](./docs/ARCHITECTURE_SPEC.md)
[![HEOS](https://img.shields.io/badge/HEOS%20Direct-Denon%20%7C%20Marantz-b45309?style=for-the-badge)](./docs/ARCHITECTURE_SPEC.md)
[![Extension](https://img.shields.io/badge/Chromium-Manifest%20V3-ff5500?style=for-the-badge)](./docs/ARCHITECTURE_SPEC.md)
[![Audio](https://img.shields.io/badge/PCM-44.1kHz%200dB%20Bit--Perfect-0ea5e9?style=for-the-badge)](./docs/ARCHITECTURE_SPEC.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=for-the-badge)](./LICENSE)

</div>

---

## Overview

**SoundClud** lets you browse, queue, scrub waveforms, and press hardware media keys directly inside the native first-party `soundcloud.com` web interface in Chromium (`Chrome`, `Brave`, `Arc`, `Edge`)—while offloading 100% of stream fetching, decoding, and **`0 dB` Bit-Perfect (`44.1 kHz / 24-bit`)** audio output to either:
1. **Headless Optical TOSLINK / CoreAudio / ALSA** (`LocalMpvBackend`, e.g., a Mac Mini wired via Mini-TOSLINK S/PDIF), or
2. **Denon / Marantz HEOS Built-In Amplifiers & Speakers Directly Over LAN** (`HeosUpnpBackend`, e.g., Marantz PM7000N — auto-waking from Network Standby, displaying live Track/Artist/Elapsed Time on the front OLED, streaming single-decode `44.1 kHz / 24-bit` `0 dB` PCM inside uncompressed `SUBFRAME_VERBATIM` FLAC with zero re-compression or digital attenuation, and providing bidirectional remote hardware analog preamplifier Master Volume & Mute control).

- **End-User Guide**: **[`docs/USER_GUIDE.md`](./docs/USER_GUIDE.md)** — Step-by-step installation, configuration, everyday usage, service management, and troubleshooting.
- **Architecture & Wire Protocol Spec**: **[`docs/ARCHITECTURE_SPEC.md`](./docs/ARCHITECTURE_SPEC.md)** — Full first-principles engineering specification (`v1.2`).
- **E2E Testing Infrastructure**: **[`docs/E2E_TESTING.md`](./docs/E2E_TESTING.md)** — Offline deterministic 4-tier end-to-end verification architecture.

---

## Architectural Highlights

1. **Always-Default SoundCloud Go+ High Quality (`256 kbps` AAC) + Native HEOS DRM Handoff**:
   - Piggybacks seamlessly and ephemereally on your existing `soundcloud.com` login session (`chrome.storage.session` + `RedactedSecret` RAM-only on receiver; zero `"cookies"` permission, zero credentials written to disk).
   - Overrides SoundCloud Web's client-side `sq` default to automatically select **`aac_256k` (`quality: "hq"`, 256 kbps AAC-LC @ 44.1 kHz)** over `hls` and `encrypted-hls` (`AES-128`), and when a major-label track is locked to Widevine CENC DRM, **automatically launches that exact `trackId` directly on your Denon/Marantz HEOS amplifier's built-in SoundCloud engine** (with full waveform scrubbing, play/pause, OLED metadata, and automatic return to `0 dB` Go+ HQ FLAC on the next track—or clean local browser fallback if HEOS SoundCloud isn't linked).
2. **Dual Strictly Independent `0 dB` Bit-Perfect Output Backends**:
   - **Use Case 1 (`LocalMpvBackend`)**: Physical `44,100 Hz` CoreAudio format locking (`--coreaudio-change-physical-format=yes`), `0 dB` unity gain, and continuous idle optical S/PDIF carrier keepalive (`anullsrc`).
   - **Use Case 2 (`HeosUpnpBackend`)**: Zero-config SSDP/mDNS/HEOS CLI discovery (`ACT-Denon:1` / `TCP 1255`), hands-free Network Standby auto-wake (`Host MCU :23` + `ACT:1`), `VORBIS_COMMENT` + `DIDL-Lite` front-OLED Track/Artist/Duration display, non-intrusive `60s` anti-standby playback keepalives, pure-Rust `44,100 Hz / 24-bit` `0 dB` Lossless FLAC HTTP streaming (`~350–650 ms` warm start & `HTTP 206` byte-range scrub), and bidirectional HEOS CLI (`:1255`) hardware analog preamplifier Master Volume & Mute control in both the Extension Popup and SoundCloud player-bar Cast Pill.
3. **Long-Mix HLS Refresh & AES-128 Session Cache**:
   - Caches `#EXT-X-MAP` (`init.mp4`) and `#EXT-X-KEY` (`AES-128`) in RAM while transparently refreshing expiring CloudFront signatures—eliminating mid-set `HTTP 403` dropouts across 1–3 hour DJ mixes.
4. **3-World Chromium Manifest V3 & Maestro MSE Virtualization**:
   - Virtualizes SoundCloud's **Maestro** `HTMLAudioElement` + `MediaSource` buffer state so native waveform scrubbing, elapsed timers, and playlist/station auto-advance work seamlessly with zero local audio decode, while preserving MacBook hardware Play/Pause/Next/Prev media keys (`navigator.mediaSession`).

---

## Repository Layout

```text
SoundClud/
├── AGENTS.md                        # Always-on workspace engineering & portability laws
├── .agents/                         # Specialist subagents, workflow skills & session hooks
├── docs/
│   ├── ARCHITECTURE_SPEC.md         # Full technical specification & wire protocol (v1.2)
│   ├── E2E_TESTING.md               # 4-tier offline E2E verification specification
│   └── USER_GUIDE.md                # End-user installation, configuration & usage guide
├── crates/
│   └── receiver/                    # Rust receiver gateway (`LocalMpvBackend` + `HeosUpnpBackend`)
├── packages/
│   ├── protocol/                    # Shared TypeScript / wire protocol v1 contracts
│   └── extension/                   # Chromium Manifest V3 extension (Chrome/Brave/Arc/Edge)
├── packaging/                       # Native macOS GUI (`SoundClud.app`) & Zero-Homebrew installers
├── scripts/                         # Universal DMG builder, extension packager & Zero-PII scanner
├── tests/                           # 100% offline deterministic Vitest, E2E & chaos suites
└── CHROMEWEBSTORE.md                # Chrome Web Store Manifest V3 listing & privacy dossier
```

---

## Quick Start

### Zero-Terminal macOS GUI Install (`SoundClud-v0.1.3-macOS-Universal.dmg`)
Works natively on **both** Apple Silicon (`M1`–`M4`) and Intel (`x86_64`, **macOS 12 Monterey+**, including the 2014 Intel Mac Mini) with **zero Terminal, zero `sudo`, and zero Homebrew**:

1. Open **`SoundClud-v0.1.3-macOS-Universal.dmg`** (from [GitHub Releases](https://github.com/Space-Cadet0/SoundClud/releases) or built locally via `npm run package:macos-dmg`) and drag **`SoundClud.app`** into **`Applications`**.
2. Launch **`SoundClud.app`**, select **Direct HEOS Network Mode** (laptop/desktop -> Denon/Marantz HEOS) or **Optical TOSLINK + HEOS Server Mode** (headless Mac Mini -> Optical S/PDIF), and click **`Install & Start Receiver`**.
3. Under **Step 2 — Browser Extension Setup** inside `SoundClud.app`, click **`Copy "chrome://extensions" & Open Browser`** and **`Show Extension Folder in Finder`**, enable **Developer mode** in `chrome://extensions`, and drag **`SoundClud Chrome Extension`** onto the tab.
4. Open `https://soundcloud.com` and select your **HEOS Amplifier** or **Optical Out** from the player-bar cast pill.

See **[`docs/USER_GUIDE.md`](./docs/USER_GUIDE.md)** for the full illustrated walkthrough, Menu Bar controls, troubleshooting, and optional Linux/SSH CLI setup.

### Optional CLI Build & Install (Linux / Headless SSH)

#### Build Universal macOS `.dmg` (Apple Silicon + Intel Monterey `11.0+`)
```bash
npm run package:macos-dmg
```

#### Headless CLI Receiver Install (`macOS 12+` or `Linux x86_64/aarch64`)
```bash
cargo build --release --bin soundclud-receiver

# Optical TOSLINK + HEOS Server (downloads SHA-256-verified standalone mpv on macOS; add --keep-awake on headless Macs)
./packaging/install/install.sh --bin-source ./target/release/soundclud-receiver

# Or pure-Rust Direct HEOS Network Mode (zero mpv needed)
./packaging/install/install.sh --bin-source ./target/release/soundclud-receiver --heos-only
```

---

## Development & Verification

```bash
# Install workspace tooling & activate .githooks/pre-commit
npm install

# Run full Zero-PII hygiene, MV3 build, strict TypeScript, offline E2E Vitest & Rust Clippy/test suite
npm run verify

# Verify Late 2014 Intel Mac Mini (macOS 12 Monterey / deployment target 11.0) compatibility
MACOSX_DEPLOYMENT_TARGET=11.0 cargo check --workspace --target x86_64-apple-darwin
```

---

## License

Released under the [MIT License](./LICENSE).
