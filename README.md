# Frost Mirror

A webcam mirror you breathe on. Blow toward your microphone and frost spreads across the glass, like breath on a cold mirror. Then draw in the frost with your mouse, a finger, or your hand in the air.

## Run it

Camera access needs `https` or `localhost`, so serve the folder rather than opening the file directly:

```sh
python3 -m http.server 8080
# open http://localhost:8080
```

Any static host (GitHub Pages, Netlify, Vercel) works too: there is no build step.

## How to use

1. Click **Step up to the mirror** and allow the camera and microphone.
2. **Blow** gently toward your mic. Frost spreads out from the middle of the glass for as long as you blow.
3. **Draw** on the frost by dragging with your mouse or finger.

- **❄ Breathe**: hold it (or hold `Space`) to frost the glass without a mic. The little bar shows how strongly your breath is being picked up.
- **☀ Melt** (or `M`): clears all the frost.
- **✋ Hand** (or `H`): hand tracking (MediaPipe, loaded on demand). Point one finger to draw, or open your palm to wipe wide.
- **◉ Snap**: saves a PNG of what's on screen.

With no camera, it shows a blurry fairy-light scene instead so you can still play with it.

## How it works

All in `frost.js`, on one 2D canvas:

1. The mirrored camera frame is blurred (canvas `filter`, or a downscale/upscale chain on Safari) and washed with an icy haze.
2. A frost texture (ferns, snowflakes, grain) is generated once per screen size and drawn on top.
3. A low-resolution float mask records where the glass is clear. It starts fully clear; your breath frosts it outward from the middle (with noise, so the edge is uneven), and drawing clears it again. The sharp camera frame is drawn through that mask.
4. Breath detection listens to the raw mic (no noise suppression) and counts a sound as breath only when it is louder than the room and noisy rather than tonal (high spectral flatness), so talking or music mostly won't frost the glass.
5. Sparkles along the drawn lines and the spreading frost, falling snow and a fingertip glow go on top.

Nothing is uploaded. The camera stays on your device.
