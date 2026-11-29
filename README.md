# paul.kinlan.me

Source repository for Paul Kinlan's personal website and blog ([paul.kinlan.me](https://paul.kinlan.me/)), built with Hugo and Tailwind CSS and deployed on Vercel with Edge Middleware, Edge Functions, Node serverless APIs, ActivityPub federation, Webmentions, Polymath Q&A, and dynamic Open Graph image generation.

- **Live site:** [https://paul.kinlan.me/](https://paul.kinlan.me/)

## Architecture

```mermaid
flowchart TB
  Hugo["Hugo + Tailwind CSS (config.toml, layouts/, content/)"] --> Static["Static Site (HTML, RSS, /llms.txt, /index.ajson)"]
  Static --> MW["middleware.ts (Vercel Edge -> @vercel/kv UA sampling)"]
  Vercel["Vercel Functions (api/)"] --> AP["ActivityPub & Discovery (/paul, /inbox, /outbox, .well-known/*)"]
  Vercel --> Ask["Ask Paul / Polymath (/ask-paul, /polymath)"]
  Vercel --> Extras["Webmentions (/api/mentions), OG Cards (/api/card), UA Stats (/api/user-agents)"]
  AP --> Firestore["Firebase Admin (Firestore) + CRON_SECRET"]
  Ask --> AI["Polymath / OpenAI / Pinecone + Vercel KV"]
```

## Subsystems & Capabilities

- **Hugo + Tailwind CSS (`config.toml`, `layouts/`, `assets/css/tailwind.src.css`):** Generates blog posts, project pages, RSS feeds, `llms.txt` (`layouts/_default/home.llms_txt.txt`), and ActivityPub JSON descriptors (`layouts/index.activity.ajson`). Vercel builds Hugo directly, so compiled CSS (`assets/css/tailwind.css`) is committed in the repository.
- **ActivityPub Federation (`api/activitypub/*`, `api/activitypub-html/render.ts`, `api/well-known/*`, `api/nodeinfo/2.1.ts`, `lib/activitypub/`, `lib/http-signature/`):** Implements WebFinger, NodeInfo 2.1, actor metadata (`/paul`), signed inbox processing (`/inbox`), followers/following, hourly note fan-out cron (`api/activitypub/sendNote.ts` in `vercel.json`), SSRF-guarded outbound fetches (`guardedFetch.js`), and Firestore storage.
- **Ask Paul & Polymath (`api/ask-paul.ts`, `api/polymath/ask.ts`, `api/polymath.js`, `lib/whatwg-flora.ts`):** Edge streaming HTML responses (`whatwg-flora`) backed by `@polymath-ai/host`, `@polymath-ai/client`, Pinecone, OpenAI, and per-minute Vercel KV admission budgets (`lib/ask-paul-admission.js`).
- **Webmentions, OG Cards & Visitor Telemetry (`api/mentions.js`, `api/card.tsx`, `middleware.ts`, `api/user-agents.ts`):** Escaped Webmention rendering, KV-metered `@vercel/og` social cards (`/api/card`), and bounded User-Agent counting in Vercel KV (`ua:v2:*`, `ua:budget:*`).
- **Verification & Security Gates (`THREAT_MODEL.md`, `tools/`):**
  - `tools/fast-gate.sh` validates `.github/workflows/software-factory-pr.yml` (`tools/check-factory-gate.py`), runs Node unit tests (`tests/*.test.mjs`), runs `npm run build`, and verifies `assets/css/tailwind.css` did not drift.
  - `.github/workflows/browser-gate.yml` runs path-filtered Puppeteer specs (`tests/*.browser.mjs` via `tools/browser-gate.sh`) when browser-affecting files change.
  - `.github/workflows/software-factory-pr.yml` provides credential-gated read-only audit observers.

## Quick Start

```sh
npm install
npm run dev
```

### Scripts & Gate Commands

- `npm run build:css` — Compile and minify `assets/css/tailwind.src.css` to `assets/css/tailwind.css`
- `npm run dev` — Build Tailwind CSS and start `hugo server -D`
- `npm run build` — Build Tailwind CSS and generate the Hugo site (`hugo`)
- `bash tools/fast-gate.sh` — Run the factory workflow guard, `node --test tests/*.test.mjs`, and `npm run build`

## Environment Variables

Deployment functions under `api/` and `middleware.ts` use:

- **Vercel KV:** Standard `@vercel/kv` environment variables for User-Agent metrics and rate-limit admission (`middleware.ts`, `api/user-agents.ts`, `lib/ask-paul-admission.js`, `lib/card-admission.js`)
- **Firebase Admin (ActivityPub):** `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`
- **ActivityPub Signing & Cron:** `ACTIVITYPUB_PUBLIC_KEY`, `ACTIVITYPUB_PRIVATE_KEY`, `CRON_SECRET`
- **Polymath / Ask Paul:** `OPENAI_API_KEY`, `PINECONE_NAMESPACE`

## Copyright

Copyright © Paul Kinlan (`config.toml`). No standalone `LICENSE` file is included in this repository.
