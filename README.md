# Record Yourself

A tiny PWA that works like Slack's **Record video clip**: record your camera, your screen, or both (camera shows as a bubble in the corner), with your mic. When you stop, preview the clip and download it.

No build step and no dependencies. It's plain HTML/CSS/JS.

## Use it

[theogibbons.github.io/record-yourself](https://theogibbons.github.io/record-yourself/) — record your camera, screen or both

## Repo

https://github.com/TheoGibbons/record-yourself

## Run locally

Camera and screen capture only work on `https://` or `localhost`.

```sh
python3 -m http.server 8080
# or: npx serve -l 8080
```

Then open http://localhost:8080 and use the browser's **Install** button to add it as an app.

## Deploy

Upload the folder to any static host (GitHub Pages, Netlify, Cloudflare Pages, S3…). After changing files, bump `CACHE` in `sw.js` so installed copies pick up the update.

## How it works

- **Sources:** `getUserMedia` for camera and mic, `getDisplayMedia` for screen (and tab/system audio when you tick "share audio").
- **Compositing:** each frame is drawn onto a canvas: the screen, with the camera clipped into a circle bottom-left (or the camera full-frame if there's no screen). A Web Worker drives the frame timer so recording continues while the tab is in the background.
- **Audio:** mic and shared audio are mixed through Web Audio into one track, so you can mute, unmute or switch the mic mid-recording.
- **Output:** `MediaRecorder` writes MP4 (H.264/AAC) where supported (Chrome, Edge, Safari), and WebM in Firefox.
- **Preview vs. output:** your camera preview is mirrored like a mirror; the recording isn't.
- **Pausing:** `MediaRecorder.pause()`/`resume()`, so the clip has no gap and the timer leaves out paused time. Pause and stop are in the toolbar and in the timer pill at the top (which also has restart: discard the clip and count down again), because Chrome's "sharing your screen" bar sits over the bottom of the screen.
- **Stopping:** clicking the browser's "Stop sharing" button also ends the recording.
