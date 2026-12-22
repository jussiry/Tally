/*
 * tip-order.js — the ranking of unimplemented TIPs on the TODO page, most
 * important first. Written by the Design dev server (POST /api/tip-order) when
 * a box is dragged on tips-todo.html; a plain global so the page also works
 * from file://. TIPs missing here are listed after these, in pages.js order.
 */

window.TIP_ORDER = [
  "tip-12-trading.html",
  "tip-7b-sleeping-routed-payments.html",
  "tip-9-offline-intermediaries.html",
  "tip-13-key-scheme-upgrade.html",
  "tip-14-encrypted-local-storage.html",
  "tip-2-circular-cancellation.html",
  "tip-15b-routing-beyond-flooding.html",
  "tip-8-bilateral-checkpoints.html",
  "tip-3b-relay-sharing.html",
  "tip-1-user-merge.html",
  "tip-6b-remote-signers.html",
  "tip-10-conflict-resolution.html"
];
