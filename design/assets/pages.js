/*
 * pages.js — the ordered index of every page in the Design site.
 *
 * This is the one piece of shared state across the standalone HTML pages: it
 * lets design.js build the same sidebar table of contents on every page without
 * each page having to list its siblings. Defined as a plain global (not fetched)
 * so the site works when opened directly from disk (file://) as well as served.
 *
 * Each entry: { href, title, status, group }. `status` uses the site
 * convention — implemented | partial (partly implemented) | plan | reference. An entry with no
 * `group` (Overview) sits at the very top, always visible. Groups are the
 * project's anatomy. Some open with an intro page named after the group (UI,
 * TIPs); Features and Under the hood have none — the Overview introduces them.
 * Features describe what the app does for its users; Under the hood holds the
 * technical specs, possibly of the same features.
 *
 * Every page, the TIPs included, is authored HTML edited directly in design/.
 * TIP entries also carry a one-line `summary`, shown on the TODO page; their
 * order there lives in assets/tip-order.js.
 */

window.DESIGN_PAGES = [
  { href: "index.html", title: "Overview", status: "reference" },

  { group: "Purpose", href: "purpose.html", title: "Purpose", status: "reference" },
  { group: "Purpose", href: "related-work.html", title: "Related work", status: "reference" },
  { group: "Purpose", href: "plan-idea.html", title: "Original idea notes", status: "reference" },

  { group: "Glossary", href: "glossary.html", title: "Glossary", status: "reference" },

  { group: "Features", href: "feature-defaulting.html", title: "Defaulting", status: "implemented" },
  { group: "Features", href: "feature-recurring-payments.html", title: "Recurring payments", status: "implemented" },

  { group: "Under the hood", href: "spec-ledger.html", title: "Ledger", status: "reference" },
  { group: "Under the hood", href: "spec-data-storage.html", title: "Data storage", status: "reference" },
  { group: "Under the hood", href: "spec-peer-communication.html", title: "Peer communication", status: "reference" },
  { group: "Under the hood", href: "relay-servers.html", title: "Relay servers", status: "reference" },
  { group: "Under the hood", href: "friendship-default.html", title: "Defaulting spec", status: "implemented" },
  { group: "Under the hood", href: "recurring-payments.html", title: "Recurring payments spec", status: "implemented" },

  { group: "UI", href: "ui.html", title: "UI", status: "reference" },
  { group: "UI", href: "render-flow.html", title: "Render flow", status: "reference" },

  { group: "Security", href: "security.html", title: "Security", status: "reference" },
  { group: "Security", href: "cryptographic-keys.html", title: "Cryptographic keys", status: "reference" },
  { group: "Security", href: "plan-performance.html", title: "Performance", status: "reference" },

  { group: "TIPs", href: "tips.html", title: "TIPs", status: "reference" },
  { group: "TIPs", href: "tips-todo.html", title: "TODO", status: "reference" },
  { group: "TIPs", href: "ordered-ledgers.html", title: "Should ledgers be ordered?", status: "reference" },
  { group: "TIPs", href: "tip-1-user-merge.html", title: "TIP-1 User merge", status: "plan",
    summary: "Merge two of your identities into one; friends move over to the new key." },
  { group: "TIPs", href: "tip-2-circular-cancellation.html", title: "TIP-2 Circular cancellation", status: "plan",
    summary: "Cancel a cycle of debts (A→B→C→A) without any money changing hands." },
  { group: "TIPs", href: "tip-3-multiple-relay-servers.html", title: "TIP-3 Multiple relay servers", status: "implemented",
    summary: "Use several relay servers at once, so no single relay is needed." },
  { group: "TIPs", href: "tip-3-relay-sharing.html", title: "TIP-3 Relay sharing (cont.)", status: "plan",
    summary: "Friends share their relay lists, so you can pick ones popular among them." },
  { group: "TIPs", href: "tip-4-add-record-by-link.html", title: "TIP-4 Add record by link", status: "implemented",
    summary: "Invite, send to or request from someone not yet on Tally with a link they open." },
  { group: "TIPs", href: "tip-5-os-notifications.html", title: "TIP-5 OS notifications", status: "implemented",
    summary: "End-to-end encrypted Web Push notifications." },
  { group: "TIPs", href: "tip-6-external-nostr-key-storage.html", title: "TIP-6 External Nostr key storage", status: "implemented",
    summary: "Keep the Nostr key outside the app, in a NIP-07 extension." },
  { group: "TIPs", href: "tip-6-remote-signers.html", title: "TIP-6 Remote signers (cont.)", status: "plan",
    summary: "Sign with a NIP-46 remote signer or a NIP-55 Android signer app." },
  { group: "TIPs", href: "tip-7-routed-payments.html", title: "TIP-7 Routed payments", status: "partial",
    summary: "Pay a non-friend through a route of friends, all or nothing; intermediaries sign within their trust limits. Version 1, with every hop online, is implemented; waking a closed app through its service worker is not." },
  { group: "TIPs", href: "tip-8-bilateral-checkpoints.html", title: "TIP-8 Bilateral checkpoints", status: "plan",
    summary: "Friends co-sign balance checkpoints so older history can be archived." },
  { group: "TIPs", href: "tip-9-offline-intermediaries.html", title: "TIP-9 Pre-approved routing", status: "plan",
    summary: "Allowances signed in advance, counted by the friend who receives, let a routed payment pass through a friend who is asleep or unreachable." },
  { group: "TIPs", href: "tip-10-conflict-resolution.html", title: "TIP-10 Conflict resolution", status: "plan",
    summary: "Contradicting records are shown to both people, who settle them with a signed withdrawal." },
  { group: "TIPs", href: "tip-11-currencies.html", title: "TIP-11 Currencies", status: "partial",
    summary: "Any currency, including ones users define, every IOU at face value; a tally per currency. Part 1 (whole-unit amounts, version 2 records, tallies from the ledger) is implemented; Part 2 so far: the standard currencies in use, an active currency with a currency chooser, and sharing." },
  { group: "TIPs", href: "tip-12-trading.html", title: "TIP-12 Trading", status: "plan",
    summary: "Exchange between currencies by signed offer and acceptance, by hand or by your own rules." },
  { group: "TIPs", href: "tip-13-key-scheme-upgrade.html", title: "TIP-13 Key scheme security upgrade", status: "plan",
    summary: "Post-quantum keys bound to each npub; hybrid encryption and signatures, friend by friend." },
  { group: "TIPs", href: "tip-14-encrypted-local-storage.html", title: "TIP-14 Encrypted local storage", status: "plan",
    summary: "Lock the app's stored data with a passphrase or passkey; notifications without exposing keys." },
  { group: "TIPs", href: "tip-15-routing.html", title: "TIP-15 Routing", status: "partial",
    summary: "Find a route of friends with enough trust on every hop, without publishing friendships. Version 1 (flooding) is implemented; faster algorithms and one routing device per user are plans." },

  { group: "Tooling", href: "tooling.html", title: "Tooling", status: "reference" },
  { group: "Tooling", href: "build.html", title: "Build & runtime", status: "reference" },
  { group: "Tooling", href: "design-roadmap.html", title: "Design roadmap", status: "partial" },
];
