// Admission-budget tests for the federation interactions renderer
// (api/activitypub-html/render.ts, paul-kinlan-me-stn4).
//
// The finding: `?url=` accepts any page of this site, the Firestore document id
// derives from the caller's raw value, and the edge cache key is the request
// URL - so an anonymous caller who VARIES the URL (any path, query param or
// fragment) gets a guaranteed cache miss and 3 uncached Firestore collection
// reads per request, forever. s-maxage only collapses requests that repeat the
// SAME query string. The bead's named remedy is an admission check
// before the reads.
//
// What render.ts ships: two per-minute budgets spent before any read, one for all
// URLs and one per URL. Over either, the answer is a 429 with no-store and ZERO
// Firestore reads; if the counters fail it is a fail-closed 503 with no-store
// (paul-kinlan-me-6xr).
//
// The handler is bundled with esbuild exactly as tests/activitypub-html-render-
// escape.test.mjs does it, and its counters are the real CounterStore over SQLite
// (tests/helpers/counter-store.mjs). Fast tier: no browser, no network, no shared
// state.
// Run with: node --test tests/activitypub-html-render-admission.test.mjs
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { build } from 'esbuild';

import { createCounters } from './helpers/counter-store.mjs';

// The Firestore client the handler sees: every collection read is recorded, so
// "a refused request reads nothing" is asserted, not assumed. Each render dual-
// reads every collection - the injective doc-id encoding and the legacy one
// (paul-kinlan-me-je6t) - so the snapshot hook is keyed by (name, id).
const FIRESTORE_STUB = `
export const firestore = () => ({
  collection: (name) => ({
    doc: (id) => ({
      collection: () => ({
        get: async () => {
          globalThis.__aphtml.reads.push(name + '/' + id);
          return globalThis.__aphtml.snapshot(name, id);
        }
      })
    })
  })
});
`;

const STUBS = {
  'firestore.js': FIRESTORE_STUB
};

const buildHandler = async (counters) => {
  globalThis.__aphtml = { reads: [], snapshot: (name, id) => ({ size: 0, docs: [] }) };
  const dir = mkdtempSync(join(tmpdir(), 'render-admission-'));
  const built = await build({
    entryPoints: [new URL('../api/activitypub-html/render.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'render-admission-stubs',
      setup(plugin) {
        plugin.onResolve({ filter: /\/firestore\.js$/ }, () => ({ path: 'firestore.js', namespace: 'stub' }));
        plugin.onLoad({ filter: /.*/, namespace: 'stub' },
          ({ path }) => ({ loader: 'js', contents: STUBS[path] }));
      }
    }]
  });
  const file = join(dir, 'handler.mjs');
  writeFileSync(file, built.outputFiles[0].contents);
  const { createRenderHandler } = await import(`file://${file}`);
  const handler = createRenderHandler(counters);
  return {
    handler,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      delete globalThis.__aphtml;
    }
  };
};

const mockResponse = () => ({
  statusCode: 0,
  headers: {},
  ends: 0,
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
  status(code) { this.statusCode = code; return { end: (body) => this.end(body) }; },
  end(body) { this.ends += 1; this.body = body; return this; }
});

const get = (handler, url) => {
  const res = mockResponse();
  return handler({ query: { url }, method: 'GET' }, res).then(() => res);
};

// The reviewer's repro, closed: distinct same-site URLs each used to be a
// guaranteed cache miss with 3 uncached reads, without limit. Now the GLOBAL
// per-minute budget caps cold renders at 60 (360 reads: 3 collections, each
// dual-read under both doc-id encodings, paul-kinlan-me-je6t), and every
// request past the budget is a 429 that reads nothing and stores nothing.
test('a caller varying the URL is bounded by the global per-minute budget: 60 renders, then 429 with zero reads', async () => {
  const counters = createCounters();
  const { handler, cleanup } = await buildHandler(counters);
  try {
    // Distinct same-site URLs - exactly the finding's lever (?url=/a, /b?r=1,
    // /c?r=2, /post/?utm=x, ...). All inside the budget: they render.
    for (let i = 0; i < 60; i++) {
      const res = await get(handler, `https://paul.kinlan.me/p${i}?r=${i}#f${i}`);
      assert.equal(res.statusCode, 200, `render ${i} inside the budget`);
      assert.equal(res.headers['cache-control'], 'public, s-maxage=300, stale-while-revalidate=600');
    }
    assert.equal(globalThis.__aphtml.reads.length, 360,
      '60 admitted renders read 3 collections under both doc-id encodings each (je6t dual-read)');

    // Request 61 in the same minute - a URL that has never been asked for:
    // refused BEFORE any read, and nothing about it is storable at the edge.
    const refused = await get(handler, 'https://paul.kinlan.me/one-too-many');
    assert.equal(refused.statusCode, 429, 'over the global budget is a 429');
    assert.equal(refused.headers['cache-control'], 'no-store',
      'a 429 must never be edge-cached - a cached one would deny the page its render after the minute rolls over');
    assert.equal(refused.headers['retry-after'], '60');
    assert.equal(refused.ends, 1, 'exactly one response');
    assert.equal(globalThis.__aphtml.reads.length, 360, 'a refused request reads nothing');

    // The next minute admits again: the budget is a rate, not a ban.
    counters.now += 60_000;
    const nextMinute = await get(handler, 'https://paul.kinlan.me/one-too-many');
    assert.equal(nextMinute.statusCode, 200, 'the next minute gets a fresh budget');
    assert.equal(globalThis.__aphtml.reads.length, 366);
  } finally {
    cleanup();
  }
});

// The second lever the global budget alone would leave open: ONE page hammered
// past its own edge-cache entry (junk outer query params bust the CDN key but
// not the ?url=). The per-URL counter caps it at 12 cold renders a minute
// while other pages keep rendering.
test('a single URL hammered past its edge-cache entry is capped per-URL; other URLs are unaffected', async () => {
  const counters = createCounters();
  const { handler, cleanup } = await buildHandler(counters);
  try {
    const hot = 'https://paul.kinlan.me/hot-post/';
    for (let i = 0; i < 12; i++) {
      const res = await get(handler, hot);
      assert.equal(res.statusCode, 200, `render ${i} of the hot URL inside its per-URL budget`);
    }
    assert.equal(globalThis.__aphtml.reads.length, 72);

    const thirteenth = await get(handler, hot);
    assert.equal(thirteenth.statusCode, 429, 'the 13th cold render of one URL in a minute is refused');
    assert.equal(thirteenth.headers['cache-control'], 'no-store');
    assert.equal(globalThis.__aphtml.reads.length, 72, 'a per-URL refusal reads nothing');

    // The refusal is per-URL, not global: a different page still renders.
    const other = await get(handler, 'https://paul.kinlan.me/another-post/');
    assert.equal(other.statusCode, 200, 'one hot URL must not starve the others');
    assert.equal(globalThis.__aphtml.reads.length, 78);

    // And the hot URL renders again once the minute rolls over.
    counters.now += 60_000;
    const after = await get(handler, hot);
    assert.equal(after.statusCode, 200, 'the next minute restores the hot URL too');
  } finally {
    cleanup();
  }
});

// The cu3 lesson applied to the fix itself: admission must not mint unbounded
// rows. The global budget is checked BEFORE the per-URL one, so a spray of distinct
// URLs leaves at most 60 per-URL rows.
test('refused requests store nothing: rows stay bounded under a spray', async () => {
  const counters = createCounters();
  const { handler, cleanup } = await buildHandler(counters);
  try {
    for (let i = 0; i < 200; i++) {
      await get(handler, `https://paul.kinlan.me/spray-${i}`);
    }
    assert.equal(counters.budgetKeys().length, 61, 'one global row and one per admitted URL');
    assert.equal(globalThis.__aphtml.reads.length, 360, 'read volume is flat once the budget is spent');
    assert.equal(counters.calls.length, 200, 'one admission call per request');
    assert.deepEqual(counters.calls[0].map(({ max }) => max), [60, 12], 'the global budget comes first');
  } finally {
    cleanup();
  }
});

// Fail-closed (the 6xr contract): losing the counters must not silently restore
// the unbounded read lever, and the 503 must leave nothing storable.
test('a counter failure is a 503 with no-store and zero reads; recovery restores renders', async () => {
  const counters = createCounters();
  counters.failing = true;
  const { handler, cleanup } = await buildHandler(counters);
  try {
    const res = await get(handler, 'https://paul.kinlan.me/post/');
    assert.equal(res.statusCode, 503, 'it fails closed');
    assert.equal(res.headers['cache-control'], 'no-store', 'the 503 is not storable');
    assert.equal(res.ends, 1, 'exactly one response');
    assert.equal(globalThis.__aphtml.reads.length, 0, 'and reads nothing');

    counters.failing = false;
    const recovered = await get(handler, 'https://paul.kinlan.me/post/');
    assert.equal(recovered.statusCode, 200);
    assert.equal(globalThis.__aphtml.reads.length, 6);
  } finally {
    cleanup();
  }
});

// Admission is for renders, not for rejections: requests that can never be a
// page (missing/unusable/foreign ?url=, non-GET) are answered before admission, so an
// attacker spraying garbage cannot burn the budget real pages need.
test('400/404/non-GET answers spend no budget', async () => {
  const counters = createCounters();
  const { handler, cleanup } = await buildHandler(counters);
  try {
    for (const [request, expected] of [
      [{ query: {}, method: 'GET' }, 404],
      [{ query: { url: '' }, method: 'GET' }, 404],
      [{ query: { url: 'not-a-url' }, method: 'GET' }, 400],
      [{ query: { url: 'javascript:alert(1)' }, method: 'GET' }, 400],
      [{ query: { url: 'https://evil.example/post/' }, method: 'GET' }, 400],
      [{ query: { url: 'https://paul.kinlan.me/post/' }, method: 'POST' }, 404]
    ]) {
      const res = mockResponse();
      await handler(request, res);
      assert.equal(res.statusCode, expected, JSON.stringify(request.query));
    }
    assert.equal(counters.calls.length, 0, 'a request that is not a render attempt must not consume budget');
    assert.equal(globalThis.__aphtml.reads.length, 0, 'and must not read Firestore');
  } finally {
    cleanup();
  }
});

// paul-kinlan-me-je6t: the Firestore document id for a ?url= page used to be
// the non-injective slash->underscore encoding. New writes use the injective
// encodeURIComponent encoding (lib/activitypub/utils/docId.ts); the renderer
// must dual-read so interactions stored under the legacy encoding still count.
test('a render dual-reads both doc-id encodings and merges the two snapshots', async () => {
  const counters = createCounters();
  const { handler, cleanup } = await buildHandler(counters);
  try {
    const url = 'https://paul.kinlan.me/a-post';
    const injectiveId = encodeURIComponent(url);
    const legacyId = url.replace(/\//g, '_');
    const likeFrom = (actorUrl) => ({ data: () => ({ actor: actorUrl }) });
    globalThis.__aphtml.snapshot = (name, id) => {
      if (name === 'likes' && id === legacyId) {
        return { size: 2, docs: [likeFrom('https://a.example/users/1'), likeFrom('https://b.example/users/2')] };
      }
      if (name === 'likes' && id === injectiveId) {
        return { size: 1, docs: [likeFrom('https://c.example/users/3')] };
      }
      return { size: 0, docs: [] };
    };

    const res = await get(handler, url);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes('Likes (3)'),
      `the count merges both encodings (got ${res.body.match(/Likes \(\d+\)/)?.[0]})`);
    for (const actorUrl of ['https://a.example/users/1', 'https://b.example/users/2', 'https://c.example/users/3']) {
      assert.ok(res.body.includes(actorUrl), `${actorUrl} renders`);
    }
    assert.ok(globalThis.__aphtml.reads.includes(`likes/${injectiveId}`)
      && globalThis.__aphtml.reads.includes(`likes/${legacyId}`),
      `both encodings are read (got ${JSON.stringify(globalThis.__aphtml.reads)})`);
  } finally {
    cleanup();
  }
});

// paul-kinlan-me-qal8, read side: a pre-je6t interaction that was re-delivered
// after the fix exists under BOTH document-id encodings. Merging the snapshots
// must not count it twice - the merge dedupes by the stored activity id.
test('a duplicated interaction stored under both encodings renders once', async () => {
  const counters = createCounters();
  const { handler, cleanup } = await buildHandler(counters);
  try {
    const url = 'https://paul.kinlan.me/a-post';
    const injectiveId = encodeURIComponent(url);
    const legacyId = url.replace(/\//g, '_');
    const activityId = 'https://remote.example/likes/dup';
    const like = { data: () => ({ id: activityId, actor: 'https://remote.example/users/alex' }) };
    globalThis.__aphtml.snapshot = (name, id) => {
      if (name !== 'likes') return { size: 0, docs: [] };
      if (id === injectiveId || id === legacyId) return { size: 1, docs: [like] };
      return { size: 0, docs: [] };
    };

    const res = await get(handler, url);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes('Likes (1)'),
      `one interaction stored twice must render once (got ${res.body.match(/Likes \(\d+\)/)?.[0]})`);
    assert.equal(res.body.split('href="https://remote.example/users/alex"').length - 1, 1,
      'the actor anchor is rendered exactly once');
  } finally {
    cleanup();
  }
});
