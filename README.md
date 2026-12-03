# Frost Mirror

Your webcam behind frosted glass. Wipe the frost away with a finger, the mouse, or your hand in the air, and it slowly grows back.

## Run it

Camera access needs `https` or `localhost`, so serve the folder rather than opening the file directly:

```sh
python3 -m http.server 8080
# open http://localhost:8080
```

Any static host (GitHub Pages, Netlify, Vercel) works too: there is no build step.

## How to use

- **Drag / touch** the glass to wipe it clear.
- **✋ Hand**: turns on hand tracking (MediaPipe, loaded on demand). Point one finger to wipe, or open your palm to wipe wide.
- **❄ Refrost** (or `R`): fogs the whole mirror again.
- **▣ Photo**: frost over a photo or video instead of the camera.
- **◉ Snap**: saves a PNG of what's on screen.
- **Regrow** slider: how fast the frost comes back (0 = never).

With no camera, it shows a blurry fairy-light scene instead so you can still play with it.

## How it works

All in `frost.js`, on one 2D canvas:

1. The mirrored camera frame is blurred (canvas `filter`, or a downscale/upscale chain on Safari) and washed with an icy haze.
2. A frost texture (ferns, snowflakes, grain) is generated once per screen size and drawn on top.
3. A low-resolution float mask records where you've wiped. The sharp camera frame is drawn through that mask, so wiped areas are clear. Each cell stays clear for a moment and then refreezes at a slightly different speed, so the frost creeps back unevenly.
4. Sparkles along the wipe edges, falling snow and a fingertip glow go on top.

Nothing is uploaded. The camera stays on your device.
