# ASCII CRT Rickroll

A self-contained, zero-dependency vanilla HTML, CSS, and JavaScript web app that renders Rick Astley's *Never Gonna Give You Up* music video as animated phosphor-green (`#39FF14`) ASCII art inside a vintage CRT terminal viewport, with hardware-synchronized audio and instant NFC-ready playback.

## Features

- **Real-time Video-to-ASCII Conversion**: Converts the actual *Never Gonna Give You Up* music video (`assets/rickroll.mp4`, cropped to its native `4:3` frame at `320x240`, 25 fps) into live ASCII frames with locked audio/video sync.
- **Zero-Allocation Canvas Pipeline**:
  - Hardware-downsamples each decoded video frame directly to the target `cols × rows` ASCII grid on an offscreen `<canvas>`.
  - Calibrates the character ramp against the browser's active monospace font metrics for strictly monotonic glyph density.
  - Uses a temporally smoothed adaptive luminance lookup table (`Uint8Array`) and light 3×3 unsharp edge enhancement to preserve facial features and movement.
  - Pre-renders `#39FF14` glyphs into an offscreen sprite atlas so rendering is a fast integer `drawImage` blit rather than thousands of per-frame `fillText` calls.
  - Locks frame updates to decoded video frames via `requestVideoFrameCallback` (with `requestAnimationFrame` fallback).
- **Vintage CRT Presentation**: Pure `#000000` background, `#39FF14` phosphor typography, subtle scanlines, edge vignette, GPU-composited phosphor bloom layer, and `prefers-reduced-motion` support.
- **Autoplay & Mobile NFC UX**: Attempts immediate unmuted autoplay on load; when browser policy blocks audio autoplay, displays a full-viewport `"CLICK TO PLAY_"` terminal prompt where the first tap/click starts both video and audio immediately.
- **Hidden Controls & Keyboard Shortcuts**: No visible UI chrome during playback. Keyboard shortcuts: `Space` / `K` (Play/Pause), `M` (Mute/Unmute), `F` (Fullscreen); controls reveal cleanly on keyboard `Tab` focus or pointer hover.

## Project Structure

```text
.
├── index.html               # Semantic HTML5 shell, CRT layers, autoplay fallback overlay
├── styles.css               # CRT aesthetics, 4:3 viewport fitting, responsive safe areas
├── app.js                   # Modular ASCII engine, glyph atlas, contrast LUT, audio sync
├── assets/
│   └── rickroll.mp4         # Cropped 4:3 (320x240, 25fps) faststart H.264 + AAC video (9.1 MiB)
├── scripts/
│   └── prepare-media.sh     # Reproducible ffmpeg crop/encode command for the video asset
├── LICENSE                  # MIT license + third-party/reference attributions
└── README.md                # Architecture, licensing, and deployment guide
```

## Reference Repositories & Licensing

This project was designed after inspecting both reference implementations:

1. **[coreyadam8/asciiplayer](https://github.com/coreyadam8/asciiplayer)**
   - **What was studied**: The Rickroll ASCII player concept, `ffmpeg`-based frame preprocessing (`mp4toframe.py`), grayscale luminance-to-character mapping (`frame2ascii.py`), and looping playback with audio (`rickrollplayer.py`).
   - **Key architectural differences**: `coreyadam8/asciiplayer` stores 39 static text frames (`80x40`, with pillarbox borders) looped via `tkinter.after()` against an 8.3 MB base64 MP3, which causes drift and does not track the full music video. Our site instead crops away the 16:9 pillarbox bars to true `4:3`, uses the complete 3m33s music video, and locks rendering directly to the `<video>` media clock.
   - **License compliance**: `coreyadam8/asciiplayer` has no OSI license and restricts use to educational/parody fair use without commercial redistribution. No code, frame text files, or base64 audio blobs from `asciiplayer` were copied into this project.

2. **[collidingscopes/ascii](https://github.com/collidingscopes/ascii)** *(MIT License, Copyright (c) 2024 Alan Ang)*
   - **What was adapted**: The core browser architecture using an offscreen `<video>` element, hidden `<canvas>` pixel extraction (`getImageData` with `{ willReadFrequently: true }`), BT.601/BT.709 perceptual luminance conversion, brightness-ramp character lookup, and main `<canvas>` rendering.
   - **Key optimizations**: `collidingscopes/ascii` draws full-resolution video frames and averages sub-pixels in nested JS loops before calling `ctx.fillText` per cell. Our renderer replaces the JS pixel loops with direct `cols × rows` hardware downsampling, replaces per-cell `fillText` with a pre-rendered `#39FF14` glyph sprite atlas, adds font density calibration + adaptive contrast, and paces rendering via `requestVideoFrameCallback`.

## Local Preview

Use any static file server that supports HTTP `Range` requests (`206 Partial Content`) so `<video>` streaming and seamless looping behave like production hosting:

```bash
npx -y serve .
```

Then open the printed `http://localhost:...` URL in your browser.

> Note: Python's built-in `python3 -m http.server` does not support HTTP `Range` requests; `npx serve`, `caddy file-server`, or a Range-capable server is recommended for media testing.

## Deployment

All assets are local and static (`~9.1 MiB` total), so the site deploys with zero build steps.

### Cloudflare Pages

`assets/rickroll.mp4` is ~9.1 MiB, well below Cloudflare Pages' 25 MiB per-file limit:

```bash
npx wrangler pages deploy . --project-name ascii-rickroll
```

Or connect your Git repository in the Cloudflare Dashboard with **Build command** left empty and **Build output directory** set to `/`.

### GitHub Pages

1. Push this directory to a GitHub repository.
2. Open **Settings → Pages**.
3. Under **Build and deployment**, select **Deploy from a branch**, pick `main` and `/ (root)`, then save.

### NFC Tag Setup

1. Deploy the site over HTTPS (GitHub Pages or Cloudflare Pages both provide automatic HTTPS).
2. Write the deployed URL (e.g., `https://your-domain.pages.dev/`) as an **NDEF URI record** to your NFC tag using an app such as *NFC Tools* (iOS/Android).
3. When scanned, phones open the link directly into the CRT terminal; if mobile Safari/Chrome blocks immediate audio autoplay, a single tap anywhere on the `"CLICK TO PLAY_"` screen starts synchronized video and audio immediately.

## Regenerating the Video Asset

If you ever need to re-encode `assets/rickroll.mp4` from a 16:9 pillarboxed master:

```bash
./scripts/prepare-media.sh /path/to/source.mp4 assets/rickroll.mp4
```
