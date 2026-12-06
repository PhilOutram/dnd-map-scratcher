export const VERSION = "v0.02";

// Newest first. Bump VERSION and prepend an entry on EVERY publish, so the live
// app always shows exactly what shipped. Dates are YYYY-MM-DD.
export const CHANGELOG = [
  {
    version: "v0.02",
    date: "2026-12-06",
    notes: ["Keeps its offline copy when you open other apps on the same site."],
  },
  {
    version: "v0.01",
    date: "2026-10-28",
    notes: [
      "First release. Rebuilt from the two MIT App Inventor apps as one web app.",
      "Pick a role: Games Master scratches the map, Players watch it appear.",
      "Peer-to-peer over WebRTC - the map never leaves the GM's device.",
      "Four-letter room codes with a QR code for players to scan.",
      "Scratch with one finger, pinch to zoom, undo, hide-again brush.",
    ],
  },
];
