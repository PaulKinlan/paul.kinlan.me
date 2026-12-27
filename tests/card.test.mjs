// Regression tests for the OpenGraph card route's request input (api/card.tsx)
// and its rendering budget (lib/card-admission.js, paul-kinlan-me-7wgy).
//
// The route hands its query string to the OpenGraph renderer: width/height are the
// canvas it allocates and the title is text it lays out. Nothing validated either,
// so a hand-crafted URL could ask for a 100000x100000 canvas, an unparsable ('abc',
// 'NaN') or negative dimension, or a title of any length (paul-kinlan-me-84w).
//
// Even a bounded render is unauthenticated CPU, so the route also admits through a
// global per-minute budget before it rasterises: over budget is a 429 with
// no-store, a counter failure is a fail-closed 503 with no-store, and a 200 is
// publicly cacheable (browsers via max-age, Workers Cache via s-maxage) so a repeat
// fetch of the same card URL never re-renders.
//
// '@cf-wasm/og' is stubbed by an ImageResponse that records the options it was
// given: the renderer's input is what has to be bounded. The real renderer needs
// the Workers runtime.
//
// Run with: node --test tests/card.test.mjs
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { build } from 'esbuild';

import { MAX_CARDS_PER_MINUTE } from '../lib/card-admission.js';
import { createCounters } from './helpers/counter-store.mjs';

const CARD_CACHE_CONTROL = 'public, immutable, no-transform, max-age=31536000, s-maxage=86400';

// Behaves like the real one at the response boundary. Its header defaults are
// lower-case and spread before the caller's, and that is worth modelling: a caller
// sending 'Cache-Control' would add a second key instead of replacing the default,
// and Headers would join the two into one list (paul-kinlan-me-h1gp).
const OG_STUB = `
export const ImageResponse = {
  async: async (element, options = {}) => {
    globalThis.__card.calls.push({ element, options });
    return new Response('stub-image', {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'cache-control': 'public, immutable, no-transform, max-age=31536000',
        ...(options.headers ?? {})
      }
    });
  }
};
`;

const buildHandler = async (counters) => {
  const dir = mkdtempSync(join(tmpdir(), 'card-route-'));
  const built = await build({
    entryPoints: [new URL('../api/card.tsx', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    // api/card.tsx compiles its JSX with the local `h` factory (the per-file
    // pragma); pin the same transform here so the harness is deterministic
    // whatever tsconfig.json says.
    jsx: 'transform',
    jsxFactory: 'h',
    plugins: [{
      name: 'og-stub',
      setup(plugin) {
        plugin.onResolve({ filter: /^@cf-wasm\/og$/ }, () => ({ path: 'og', namespace: 'stub' }));
        plugin.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: OG_STUB }));
      }
    }]
  });
  const file = join(dir, 'card.mjs');
  writeFileSync(file, built.outputFiles[0].contents);
  const { createCardHandler } = await import(`file://${file}`);
  return { handler: createCardHandler(counters), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

// The card element is a plain object tree; the title is the one string the caller
// controls inside it, so it is read back from there rather than assumed.
const titleIn = (element) => {
  const texts = [];
  const walk = (node) => {
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === 'object' && 'props' in node) walk(node.props.children);
  };
  walk(element);
  return texts.find((text) => text !== 'paul.kinlan.me') ?? null;
};

test('the card canvas and title are bounded, whatever the query string asks for', async () => {
  globalThis.__card = { calls: [] };
  const { handler, cleanup } = await buildHandler({ admit: async () => true });
  try {
    const run = async (query = '') => {
      globalThis.__card.calls.length = 0;
      const res = await handler(new Request(`https://paul.kinlan.me/api/card${query}`));
      const call = globalThis.__card.calls[0];
      return { res, call, options: call && call.options };
    };

    // Control: the documented shape still renders, at the historical default size.
    let card = await run('');
    assert.equal(card.res.status, 200);
    assert.equal(card.res.headers.get('content-type'), 'image/png',
      'the renderer response is returned untouched');
    assert.deepEqual(card.options, { width: 800, height: 418, headers: { 'cache-control': CARD_CACHE_CONTROL } });
    assert.equal(titleIn(card.call.element), '');

    // ...and a title the caller sends is rendered as sent.
    card = await run('?title=Hello%20world');
    assert.deepEqual(card.options, { width: 800, height: 418, headers: { 'cache-control': CARD_CACHE_CONTROL } });
    assert.equal(titleIn(card.call.element), 'Hello world');

    // A size inside the range is honoured, so this is a bound and not a fixed size.
    card = await run('?width=1200&height=630');
    assert.deepEqual(card.options, { width: 1200, height: 630, headers: { 'cache-control': CARD_CACHE_CONTROL } });

    // Huge dimensions are clamped: the renderer never sees a canvas nobody asked
    // to rasterise, and the request still produces a card.
    card = await run('?width=100000&height=100000');
    assert.equal(card.res.status, 200);
    assert.deepEqual(card.options, { width: 2400, height: 2400, headers: { 'cache-control': CARD_CACHE_CONTROL } });

    // Absurdly small ones clamp up, so a "card" is still a card.
    card = await run('?width=10&height=10');
    assert.deepEqual(card.options, { width: 200, height: 200, headers: { 'cache-control': CARD_CACHE_CONTROL } });

    // An unbounded title is truncated rather than laid out.
    const long = 'A'.repeat(5000);
    card = await run(`?title=${long}`);
    assert.equal(card.res.status, 200);
    assert.equal(titleIn(card.call.element).length, 200,
      'the title is capped at 200 characters');

    // A value that cannot be a canvas size is the caller's error, and it never
    // reaches the renderer as NaN/negative: those used to be rasteriser errors
    // (a 500) or an unbounded allocation.
    for (const value of ['abc', 'NaN', 'Infinity', '-100', '0', '1e5', ' 500', '0x10',
      '99.5', '999999999999', '', ' ', 'null']) {
      for (const parameter of ['width', 'height']) {
        const { res, call } = await run(`?${parameter}=${encodeURIComponent(value)}`);
        // An empty value is the documented absence, not an error.
        if (value === '') {
          assert.equal(res.status, 200, `${parameter}=${value} is the default`);
          continue;
        }
        assert.equal(res.status, 400, `${parameter}=${value} must be a 400, not a renderer error`);
        assert.equal(await res.text(), `invalid ${parameter}`);
        assert.equal(call, undefined,
          `${parameter}=${value} must not reach the renderer`);
      }
    }
  } finally {
    cleanup();
    delete globalThis.__card;
  }
});

// --- the rendering budget (lib/card-admission.js, paul-kinlan-me-7wgy) -------

const buildRig = async () => {
  globalThis.__card = { calls: [] };
  const counters = createCounters();
  const { handler, cleanup } = await buildHandler(counters);
  const run = async (query = '') => {
    globalThis.__card.calls.length = 0;
    const res = await handler(new Request(`https://paul.kinlan.me/api/card${query}`));
    return { res, rendered: globalThis.__card.calls.length > 0, body: await res.text() };
  };
  return { counters, run, restore: () => { cleanup(); delete globalThis.__card; } };
};

test('the per-minute budget caps rasterisation: 60 served, then 429 with no render', async () => {
  const rig = await buildRig();
  try {
    for (let i = 0; i < MAX_CARDS_PER_MINUTE; i++) {
      const { res } = await rig.run(`?title=card%20${i}`);
      assert.equal(res.status, 200, `card ${i} inside the budget`);
      assert.equal(res.headers.get('cache-control'), CARD_CACHE_CONTROL, 'one directive list (h1gp)');
    }

    const refused = await rig.run('?title=one%20too%20many');
    assert.equal(refused.res.status, 429);
    assert.equal(refused.res.headers.get('cache-control'), 'no-store',
      'a cached 429 would deny the card after the minute rolls over');
    assert.equal(refused.res.headers.get('retry-after'), '60');
    assert.equal(refused.res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(refused.rendered, false, 'a refused request never reaches the renderer');
    assert.ok(!refused.body.includes('one too many'), 'the refusal does not reflect the query back');
    assert.equal(rig.counters.budgetKeys().length, 1, 'nothing is stored per caller input');

    rig.counters.now += 60_000;
    assert.equal((await rig.run('?title=a%20fresh%20minute')).res.status, 200, 'the next minute admits again');
  } finally {
    rig.restore();
  }
});

test('a counter failure is a 503 with no-store and zero renders; recovery restores rendering', async () => {
  const rig = await buildRig();
  try {
    rig.counters.failing = true;
    const refused = await rig.run('?title=Hi');
    assert.equal(refused.res.status, 503, 'it fails closed (paul-kinlan-me-6xr)');
    assert.equal(refused.res.headers.get('cache-control'), 'no-store');
    assert.equal(refused.rendered, false);

    rig.counters.failing = false;
    const recovered = await rig.run('?title=Hi');
    assert.equal(recovered.res.status, 200);
    assert.equal(recovered.rendered, true);
  } finally {
    rig.restore();
  }
});

test('invalid input spends no budget', async () => {
  const rig = await buildRig();
  try {
    for (let i = 0; i < 50; i++) {
      const { res, rendered } = await rig.run(`?width=abc&spray=${i}`);
      assert.equal(res.status, 400);
      assert.equal(rendered, false);
    }
    assert.equal(rig.counters.calls.length, 0);
  } finally {
    rig.restore();
  }
});
