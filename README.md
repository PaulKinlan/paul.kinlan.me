# paul.kinlan.me

Source repository for Paul Kinlan's personal website and blog ([paul.kinlan.me](https://paul.kinlan.me/)), built with Hugo and Tailwind CSS and served by one Cloudflare Worker: the generated pages as static assets, plus ActivityPub federation, Webmentions, User-Agent statistics and Open Graph images.

- **Live site:** [https://paul.kinlan.me/](https://paul.kinlan.me/)

## Architecture

```mermaid
flowchart TB
  Visitor --> Worker["Worker (worker/index.ts): redirects, headers, routes"]
  Hugo["Hugo + Tailwind CSS (config.toml, layouts/, content/)"] --> Assets["Static assets (public/)"]
  Worker --> Assets
  Worker --> AP["ActivityPub and discovery (/paul, /inbox, /outbox, /.well-known/*)"]
  Worker --> Cache["Workers Cache"]
  Cache --> Extras["/followers, /api/mentions, /api/card, /api/user-agents, /api/activitypub-html/render"]
  Extras --> Counters["Counters (Durable Object)"]
  Worker --> Counters
  AP --> Firestore["Firestore: followers and interactions"]
  Cron["Hourly cron"] --> AP
```

## Subsystems & Capabilities

- **Hugo + Tailwind CSS (`config.toml`, `layouts/`, `assets/css/tailwind.src.css`):** Generates blog posts, project pages, RSS feeds, `llms.txt` (`layouts/_default/home.llms_txt.txt`), and ActivityPub JSON descriptors (`layouts/index.activity.ajson`). The build runs `hugo -D`, so a post marked `draft: true` is still published at its URL. Compiled CSS (`assets/css/tailwind.css`) is committed.
- **Worker (`worker/`, `wrangler.jsonc`, `lib/http.ts`, `lib/redirects.js`, `lib/site-headers.js`):** Routes requests to the handlers in `api/`, redirects the other domains and old URL shapes, and sets the security headers. Static files get the same headers from `public/_headers`, which the build generates.
- **ActivityPub Federation (`api/activitypub/*`, `api/activitypub-html/render.ts`, `api/well-known/*`, `api/nodeinfo/2.1.ts`, `lib/activitypub/`, `lib/http-signature/`):** WebFinger, NodeInfo 2.1, actor metadata (`/paul`), signed inbox processing (`/inbox`), followers/following, SSRF-guarded outbound fetches (`guardedFetch.js`), and storage through a small Firestore REST client (`lib/firestore.js`). An hourly cron sends the newest post to followers (`lib/activitypub/sendNote.ts`) when the `SEND_NOTES` variable is `on`.
- **Webmentions, OG Cards & Visitor Statistics (`api/mentions.js`, `api/card.tsx`, `api/user-agents.ts`):** Escaped Webmention rendering, social cards, and bounded User-Agent counts. Per-minute budgets and counts live in one Durable Object (`worker/counters.ts`, `lib/counter-store.js`).
- **Verification & Security Gates (`THREAT_MODEL.md`, `tools/`):**
  - `tools/fast-gate.sh` validates `.github/workflows/software-factory-pr.yml` (`tools/check-factory-gate.py`), runs Node unit tests (`tests/*.test.mjs`), runs `npm run build`, and verifies `assets/css/tailwind.css` did not drift.
  - `.github/workflows/browser-gate.yml` runs path-filtered Puppeteer specs (`tests/*.browser.mjs` via `tools/browser-gate.sh`) when browser-affecting files change.
  - `.github/workflows/software-factory-pr.yml` provides credential-gated read-only audit observers.

## Quick Start

```sh
npm install
npm run dev      # Hugo only, with live reload
npm run build && npm run preview   # the whole site, Worker included
```

### Scripts & Gate Commands

- `npm run build:css` — Compile and minify `assets/css/tailwind.src.css` to `assets/css/tailwind.css`
- `npm run dev` — Build Tailwind CSS and start `hugo server -D`
- `npm run build` — Build Tailwind CSS, generate the Hugo site (`hugo -D`) and write `public/_headers`
- `npm run preview` — Run the built site and the Worker locally (`wrangler dev`)
- `npm run types` — Generate the Worker's binding types
- `npm run deploy` — Deploy the built site
- `bash tools/fast-gate.sh` — Run the factory workflow guard, `node --test tests/*.test.mjs`, and `npm run build`

## Configuration

`wrangler.jsonc` holds the settings. The Worker also needs these secrets (`wrangler secret put <NAME>`, or `.dev.vars` locally):

- **Firestore (ActivityPub storage):** `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`
- **ActivityPub signing:** `ACTIVITYPUB_PUBLIC_KEY`, `ACTIVITYPUB_PRIVATE_KEY`

## Copyright

Copyright © Paul Kinlan (`config.toml`). No standalone `LICENSE` file is included in this repository.
