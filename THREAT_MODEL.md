# THREAT_MODEL.md - paul.kinlan.me

Tracked in-repo threat model (the nightly factory threat-model station reads this file and treats Section 7 as recorded dispositions; do not report Section 7 items as active findings). Bootstrapped from current source. Deterministic ids `ep-N` refer to the scanner's entry points; `paul-kinlan-me-*`/ADR ids refer to in-code notes and beads.

## 1. System Overview & Architecture

A static Hugo site served by one Cloudflare Worker (`worker/index.ts`), which also runs the handlers in `api/`:

- `worker/index.ts` - routing, redirects (`lib/redirects.js`), security headers (`lib/site-headers.js`) and visitor counting. Every page request counts its User-Agent, outside `/api/` and the static directories in `wrangler.jsonc`.
- `worker/counters.ts` + `lib/counter-store.js` - one Durable Object holding every short-lived counter: per-minute admission budgets, and User-Agent counts (60s, at most 100 new ones a minute, 512 bytes, ADR `paul-kinlan-me-7wx`) (ep-2).
- `api/activitypub/*` - single-actor federation. `inbox.ts` verifies HTTP signatures (`lib/http-signature`, `verifyInboxActivity.ts`, ep-3) and writes Follow/Like/Announce/Create/Undo into Firestore; `lib/activitypub/sendNote.ts` is the hourly cron fan-out, which has no HTTP route and runs only when `SEND_NOTES` is `on`; `actor.ts` and `followers.ts` serve the public collection, and `/outbox` is a generated file. `lib/firestore.js` is the storage client (REST, service-account token).
- `api/activitypub-html/render.ts` - `?url=`-keyed embed of stored likes/announces/replies, cached, admission-budgeted before any Firestore read (ep-12).
- `api/mentions.js` - webmention.io proxy/renderer with `guardedFetch`, LRU + per-instance upstream fetch budget.
- `api/card.tsx` (OG image; admission-budgeted before any rasterisation, 200 cached via `s-maxage`, `paul-kinlan-me-7wgy`), `api/user-agents.ts` (publishes the counts), `api/well-known/*`, `api/nodeinfo`.
- Dev/CI-only: `findprevtitle.py` (ep-1), `tools/*` (ep-7, ep-8/9, ep-10), `tests/*`, `.github/workflows/*`.

## 2. Trust Boundaries & Actors

Actors: **Site owner / author** (content + repo, trusted); **developer / lane** (repo tree, local tools, trusted); **anonymous visitor** (untrusted); **federated peer** (untrusted, but authenticated per request by HTTP signature); **webmention.io** (third-party transport, document untrusted); **Durable Object / Firestore** (stateful backends); **CI runner + model credential** (privileged).

Boundaries crossed: internet -> Worker (unauthenticated); signature header -> verified actor identity -> Firestore; Firestore/federation data -> HTML rendered on this origin; this origin -> peer-controlled URLs (`guardedFetch`); CI -> `GEMINI_API_KEY`.

## 3. Explicitly Trusted (Non-Threats)

Auditors must NOT flag these:

- **Site-authored content** in `content/`, `layouts/`, `data/`: written by the owner, never a runtime injection source.
- **Dev/CI tooling** - `findprevtitle.py` passes a list argv to `subprocess.run(['git','log',...])` with no shell (ep-1); `tools/test-check-factory-gate.py` spawns `sys.executable` with a fixed script (ep-7); `tools/browser-gate/run.mjs` spawns commands from the repo-owned manifest with argv arrays, a detached process group and a hard timeout (ep-10).
- **Static component templates** - `air-horner.js` `innerHTML` assignments are literal CSS/markup with no interpolation (ep-4/ep-5); `share-button.js` builds its shadow DOM from constants, and its one dynamic navigation sink is scheme-gated by `ShareButton.navigationUrl()` (ep-6).
- **Counter SQL** - `lib/counter-store.js` runs constant statements with bound parameters (ep-2, ep-12).
- **Guards, not bugs** - the `sha-256` digest regex and `timingSafeEqual` comparison (ep-3), `safeUrl`'s scheme drop, `escapeHtml`'s five-character replace and `BlockedRequestError` refusal paths are enforcement.
- Environment secrets, the `file` sink and `runs/`/`findings/` artifacts, and the node:test/browser test suites.

## 4. Untrusted Attack Surfaces

- `/inbox` POST: body, `Signature`/`Digest`/`Date`/`Host` headers, `keyId`, activity shape (ep-3 path).
- `/followers`, `/outbox`, `/paul`, `/nodeinfo`, `/.well-known/*`, `/authorize_interaction`: unauthenticated reads.
- `/api/activitypub-html?url=` (ep-12): caller-controlled storage key + cache key.
- `/api/mentions?url=&count=` + `Referer` header.
- `/api/card?width=&height=&title=`; `/api/user-agents`.
- `User-Agent` header (counted on every page request; its cardinality is the thing to watch).
- Remote actor documents, inboxes and key ids (SSRF + egress amplification); webmention.io document; npm dependency tree (`@cf-wasm/og`, `whatwg-flora-tmpl`); GitHub Actions refs.

## 5. Bug-Shape Hints from History

The mined window reports 0 commits/0 beads, so the checked-in fix notes are the record. Recurring shapes and the question each implies:

1. **Unbounded caller-keyed state / read amplification** (`cu3` raw-UA keys, `stn4` cold-render Firestore reads, `40ak` whole-collection follower read, `rcvl` Referer-minted mention cache). Ask: does a new path mint a key or a read per caller input, and is the counter key itself bounded?
2. **Unsafe interpolation into third-party HTML** (`dmo`, mentions/activitypub-html XSS lanes). Ask: does every new renderer import `escapeHtml`/`safeUrl` from `lib/escape.js` for every text value and every `href`/`src`?
3. **Header named but not actually covered** (wrong-case `Digest`, digest value swap, missing `(request-target)` `jzm5`, host binding). Ask: is the header's VALUE compared, not merely listed in `headers=`?
4. **Signature proves the sender, not ownership of the row** (`hnk` Undo deleting another actor's Like/Announce). Ask: does every mutation re-check the verified actor against the stored record?
5. **Dependency error objects leaking credentials** (`e805`/`0elw`: openai AxiosError carries `Authorization`). Ask: is an upstream error object ever returned or logged rather than reduced to a status?
6. **Fail-open cache ordering** (`x216`, `6xr`): a cacheable header set before the read succeeds. Ask: are the reads awaited before the first status/header write, and does a storage failure answer no-store?
7. **A fix applied to one copy/sibling only** (`dmo` duplicated escape helpers). Ask: was the fix applied everywhere the pattern exists?

## 6. Security Invariants for Auditors

1. No `fetch()` on a peer-controlled URL outside `guardedFetch()`/`isSafeFederationUrl()`; https only, no credentials in the URL, every resolved answer global-unicast, redirects refused (`lib/activitypub/utils/guardedFetch.js`). The address is not pinned into the connection, because Workers `fetch` cannot do that; a name that changes its answer between the check and the connect is stopped by the Workers runtime, which has no route to private addresses.
2. Every third-party value rendered as HTML passes `escapeHtml`; every interpolated `href`/`src` passes `safeUrl` (parsed form emitted, non-http(s) dropped).
3. `/inbox` signatures must cover `(request-target)`, `date`, `digest` and (when required) `host`; the covered digest value is compared with the raw body via `timingSafeEqual`; 5-minute freshness window.
4. Every unauthenticated path that renders or lists stored data on demand has a per-minute admission budget that fails closed (503 + no-store), and commits nothing cacheable before the reads succeed: `api/card.tsx` (60/min, `paul-kinlan-me-7wgy`), `api/user-agents.ts` (120/min, `paul-kinlan-me-60e8`), `api/activitypub-html/render.ts` (60/min and 12/min per URL, `paul-kinlan-me-stn4`). Budgets are spent on cache misses only. A budget keyed by caller input comes after a global one, so refused requests store nothing.
5. Caller-controlled field/option NAMES are never forwarded to a dependency; use an allowlist.
6. A caller-influenced value that becomes a storage id must be injective (`/`->`_` is not). New writes use the injective encoding for the interaction records (je6t) and for the followers/actors collections (001q); read, dedupe and delete paths cover the pre-fix legacy ids, and the guards bound the id to Firestore's 1500-byte limit (g5bp).
7. Secrets never reach responses or logs; untrusted text in logs only via `logSafeText`/`logSafePeerId`.
8. CI: third-party actions pinned to 40-hex SHAs, `contents: read`, no `secrets.` in a job-level `if`, paid credential gated by `preflight` (`tools/check-factory-gate.py`).

## 7. Explicit Exclusions (Wontfix / Accepted Risks)

- **Site-wide `script-src 'unsafe-inline'` in the global CSP** (`SITE_HEADERS` in `lib/site-headers.js`; deciding bead `paul-kinlan-me-qz62`, disposition bead `paul-kinlan-me-lsus`, accepted 2026-11-12): retained deliberately for first-party AUTHORED inline scripts - nine posts ship them (goldmark renders them with `unsafe=true`, `config.toml`), and dropping `'unsafe-inline'` broke that authored content (review FAIL on b0d7e164, recorded in `tests/csp-contract.test.mjs`). Mitigations: the routes that render third-party data (`/api/activitypub-html*`, `/api/mentions*`) serve a scoped `default-src 'none'` policy with no script directive at all, pinned by `tests/csp-contract.test.mjs`. Re-open if the inline-script posts are converted to external scripts or a scoped policy regresses. Audit rows for this (rule ids `tm-csp-unsafe-inline*`, `tm-unsafe-inline-csp`) are this accepted risk; suppress them, do not re-report.
- **`/followers` publishes every follower actor id**: ActivityPub `OrderedCollectionPage` semantics; bounded to 20/page, 100 pages, cached.
- **Raw User-Agent strings** are stored 60s and published by `/api/user-agents` (<=100 rows, 512-byte labels): the visitor dashboard's accepted design.
- **Federation endpoints carry no CSRF token**: they are authenticated by HTTP signature, not cookies.
- **Content authored in `content/**` is trusted**; a malicious contribution is a repo-integrity/review concern, not a runtime trust boundary.
- **Local dev/CI scripts and loopback test servers** (ep-1, ep-7, ep-8, ep-9, ep-10) are trusted; they never run with untrusted input.
