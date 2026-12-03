# Frost Mirror

A webcam mirror you breathe on. Lean in close and blow: a bright puff blooms at your mouth and frost spreads across the glass, like breath on a cold mirror. Then wipe it away with your hand in the air, or draw in it with your mouse or finger.

## Run it

Camera access needs `https` or `localhost`, so serve the folder rather than opening the file directly:

```sh
python3 -m http.server 8080
# open http://localhost:8080
```

Any static host (GitHub Pages, Netlify, Vercel) works too: there is no build step.

## How to use

1. Click **Step up to the mirror** and allow the camera and microphone.
2. Wait a moment while the face and hand trackers load.
3. **Lean in, make an "O" and blow.** Frost blooms out from your mouth for as long as you hold it. The little **Face / Mouth / Breath** lights at the top left show what the mirror is sensing. Add `#debug` to the address to see the numbers.
4. **Wipe** it with an open palm in the air, draw with one finger, or drag with your mouse.

- **☀ Melt** (or `M`): clears all the frost.
- **✋ Hand** (or `H`): turns hand wiping on and off. It's on once the tracker loads.
- **◉ Snap**: saves a PNG of what's on screen.

With no camera, it shows a blurry fairy-light scene that frosts over by itself so you can still draw on it.

## How it works

All in `frost.js`, on one 2D canvas:

1. The mirrored camera frame is blurred (canvas `filter`, or a downscale/upscale chain on Safari) and washed with an icy haze.
2. A frost texture (ferns, snowflakes, grain) is generated once per screen size and drawn on top.
3. A low-resolution float mask records where the glass is clear. It starts fully clear; your breath frosts it outward from your mouth (with noise, so the edge is uneven), and wiping clears it again. The sharp camera frame is drawn through that mask.
4. Breath is sensed two ways, and either one is enough (both together frost fastest):
   - **Camera**: MediaPipe Face Landmarker finds your mouth and reads its blendshapes (`jawOpen`, `mouthFunnel`, `mouthPucker`) to tell whether it's shaped for blowing. Holding an "O" or "haa" for a fifth of a second frosts the glass, more strongly the closer you are.
   - **Sound**: the raw mic (no noise suppression) listens for something louder than the room and noisy rather than tonal (high spectral flatness). It counts while your face has been seen in the last moment, or on its own if face tracking can't load.
   - Brief tracking drop-outs (blinking, leaning in very close) are forgiven, and the frost keeps growing from your last mouth position.
5. MediaPipe Hand Landmarker runs on alternate frames for wiping. Wiping pauses while you're blowing so a hand near your mouth doesn't erase the frost as it forms.
6. Sparkles along the wiped lines and the spreading frost, the glowing breath puff, falling snow and a fingertip glow go on top.

Nothing is uploaded. The camera stays on your device.
