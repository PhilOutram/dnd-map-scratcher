# DnD Map Scratcher

Reveal a dungeon map at the table. The Games Master scratches the fog away with a finger
and every player's screen keeps up.

One app, two roles. Open it, pick **Games Master** or **Player**.

## How it works

The GM's device is the host. It holds the only copy of the map and pushes both the map and
the fog straight to the players over a **WebRTC data channel** - so on the same wifi,
nothing leaves the room. A public signalling broker introduces the two devices and then
drops out of the loop, which is why this app has no backend and costs nothing to run.

Players install nothing. They scan the QR code or type four letters.

## The fog

The fog is a coarse bitmask (longest side 256 cells) held in the **map image's own
coordinate space**, never the canvas's. Both sides share that one space and each maps it
onto its own viewport, so a phone and a tablet with different screen shapes stay in exact
agreement. Drawn stretched over the map, the coarse mask's upscale blur becomes the fog's
soft edge for free.

While scratching, only brush strokes cross the wire (a few bytes each, batched every
90ms). A full mask is sent on join, undo, re-fog and reveal-all, run-length encoded to a
few hundred bytes.

## Controls

**Games Master** - one finger scratches, two fingers pan and pinch to zoom. Reveal or Hide
brush, a size slider, Undo, and under *More*: load a different map, cover the map again,
reveal everything, or get a new join code. *Player view* shows exactly what the table sees.

**Players** - pan and pinch only. They cannot reveal anything.

## Running it locally

Any static server will do, for example:

```bash
python -m http.server 5184
```

Then open <http://localhost:5184>. Two browser tabs are enough to try both roles.

## Files

| File | Does |
|---|---|
| `app.js` | Screens, roles, the shared canvas stage, pointer input |
| `fog.js` | The mask, run-length wire encoding, fog rendering, undo |
| `mapimg.js` | Map loading and downscaling, the pan/zoom viewport |
| `net.js` | PeerJS host and guest sessions, the wire protocol |

To move signalling onto your own PeerServer instead of the public broker, fill in
`PEER_OPTIONS` at the top of `net.js`. Nothing else changes.
