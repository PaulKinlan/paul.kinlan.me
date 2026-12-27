// Node-tier tests for the browser-gate RUNNER plan + cache key
// (paul-kinlan-me-1i3). Like the selector tests these run in the fast gate and
// MUST NOT launch Chrome or a build: they only exercise the pure planning layer
// (what WOULD run, in what order, bounded how, isolated where) and the cache-key
// binding. The real serial/timed/isolated Chrome run and the build-before-run
// behaviour are proven by the CI workflow and by a hand run recorded on the bead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { loadManifest, selectFromFiles } from '../tools/browser-gate/select.mjs';
import { plan, cacheKey, runtimeFingerprint, chromeBuildId, readCacheRecord, writeCacheRecord } from '../tools/browser-gate/run.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const manifest = loadManifest(repoRoot);
const manifestRaw = readFileSync(join(repoRoot, 'tools', 'browser-gate', 'manifest.json'), 'utf8');
const fingerprint = runtimeFingerprint(repoRoot);

function planFor(...files) {
  const selection = selectFromFiles(files, manifest, repoRoot);
  return plan({ repoRoot, selection, tree: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', all: false });
}

// --- the build runs ONCE, only when a site-coupled spec is selected ---------
test('plan: a fixture-only delta schedules NO build', () => {
  const p = planFor('api/mentions.js');
  assert.equal(p.build, null);
  assert.deepEqual(p.specs.map((s) => s.spec), [
    'tests/mentions-input.browser.mjs',
    'tests/mentions.xss.browser.mjs',
  ]);
  assert.ok(p.specs.every((s) => s.siteCoupled === false));
  assert.ok(p.specs.every((s) => !('SITE_DIR' in s.env)), 'fixture specs must not get SITE_DIR');
});

test('plan: a site-coupled delta schedules exactly ONE build for the shared tree', () => {
  const p = planFor('layouts/_default/baseof.html');
  assert.ok(p.build, 'site-coupled selection must build');
  assert.equal(p.build.once, true);
  assert.deepEqual(p.build.command, manifest.siteBuild.command);
  assert.equal(p.build.timeoutSec, manifest.siteBuild.timeoutSec);
  const coupled = p.specs.filter((s) => s.siteCoupled);
  assert.equal(coupled.length, 3);
  for (const s of coupled) {
    assert.equal(s.env.SITE_DIR, '<repoRoot>/public', 'every site-coupled spec shares the same built tree');
  }
});

// --- serial, bounded, isolated ---------------------------------------------
test('plan: every spec is bounded, serial, and gets the run evidence dir', () => {
  const p = planFor('package.json'); // deps shared -> all seven
  assert.equal(p.specs.length, 7);
  for (const s of p.specs) {
    assert.ok(Number.isFinite(s.timeoutSec) && s.timeoutSec > 0, `${s.spec} needs a timeout`);
    assert.equal(s.env.BROWSER_GATE_EVIDENCE_DIR, '<run-evidence-dir>', 'evidence is isolated per run');
  }
  // plan order is the execution order (the runner iterates it serially), and the
  // selector's contract is stable ALPHABETICAL order - independent of where the
  // entries sit in the manifest. (paul-kinlan-me-1b6: this used to assert manifest
  // declaration order, which passed only by coincidence while the two agreed.)
  const planned = p.specs.map((s) => s.spec);
  assert.deepEqual(planned, [...planned].sort(), 'specs run in stable alphabetical order (reproducible)');
});

test('cache: the default cache dir lives outside the repo, so a local run cannot dirty the worktree', (t) => {
  if (process.env.BROWSER_GATE_CACHE_DIR) {
    t.skip('BROWSER_GATE_CACHE_DIR is set in this environment; the default is what 6lw pins');
    return;
  }
  const p = planFor('api/mentions.js');
  assert.ok(!p.cache.dir.startsWith(repoRoot), `default cache dir ${p.cache.dir} must not sit inside the worktree`);
});

test('fingerprint: the chrome binding covers launcher stat, realpath and sibling files', () => {
  const saved = process.env.PUPPETEER_EXECUTABLE_PATH;
  try {
    // Any statable file proves the binding SHAPE:
    // env:<path-hash>|launcher:<size>-<mtime>-<ctime>|real:<hash>-<size>-<mtime>-<ctime>[|bin:..][|ver:..]
    process.env.PUPPETEER_EXECUTABLE_PATH = join(repoRoot, 'package.json');
    const bound = chromeBuildId(repoRoot);
    assert.match(bound, /env:[0-9a-f]{16}\|launcher:\d+-\d+-\d+\|real:[0-9a-f]{12}-\d+-\d+-\d+/);
    delete process.env.PUPPETEER_EXECUTABLE_PATH;
    assert.ok(!chromeBuildId(repoRoot).includes('env:'), 'with no override the bundled-build scan answers instead');
  } finally {
    if (saved === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
    else process.env.PUPPETEER_EXECUTABLE_PATH = saved;
  }
});

test('fingerprint: a Chrome upgrade behind a byte-identical launcher changes the binding (6ld repro)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-6ld-'));
  const saved = process.env.PUPPETEER_EXECUTABLE_PATH;
  try {
    // The VM's real shape: a small launcher script next to the browser binary
    // (/opt/google/chrome/chrome) and a VERSION file - neither of which the
    // launcher-stat-only binding used to read.
    const launcher = join(dir, 'google-chrome');
    writeFileSync(launcher, '#!/bin/bash\nexec "$(dirname "$0")/chrome" "$@"\n');
    writeFileSync(join(dir, 'chrome'), 'bin-v1\n');
    writeFileSync(join(dir, 'VERSION'), '155.0.0.0\n');
    const binV1 = statSync(join(dir, 'chrome'));
    process.env.PUPPETEER_EXECUTABLE_PATH = launcher;
    const before = chromeBuildId(dir);

    // 'Upgrade': the launcher is never touched; the new binary keeps size AND
    // mtime (dpkg restores packaged mtimes; pinned explicitly here), only its
    // bytes and VERSION change - the exact shape that replayed a stale PASS.
    writeFileSync(join(dir, 'chrome'), 'bin-v2\n');
    utimesSync(join(dir, 'chrome'), binV1.atime, binV1.mtime);
    writeFileSync(join(dir, 'VERSION'), '156.0.0.0\n');
    const after = chromeBuildId(dir);

    assert.notEqual(before, after, 'a different browser version at an identical launcher must change the binding');
    assert.match(after, /ver:[0-9a-f]{12}/, 'the sibling VERSION content hash is what catches it');
  } finally {
    if (saved === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
    else process.env.PUPPETEER_EXECUTABLE_PATH = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fingerprint: a size+mtime-preserving binary swap still changes the binding via ctime (huyr repro)', () => {
  // This VM's REAL apt shape: /opt/google/chrome has NO VERSION file, so before
  // huyr the only catch for the browser itself was bin:<size>-<mtime> - and
  // dpkg restores mtimes from the .deb while utimes() pins atime/mtime, so a
  // same-size byte swap replayed a stale PASS (measured BINDING EQUAL true at
  // 5050d639). No API can set st_ctime back: any replacement or in-place write
  // advances it, so the stat components now carry ctime in microseconds.
  const dir = mkdtempSync(join(tmpdir(), 'bg-ctime-'));
  const saved = process.env.PUPPETEER_EXECUTABLE_PATH;
  try {
    writeFileSync(join(dir, 'google-chrome'), '#!/bin/bash\nexec "$(dirname "$0")/chrome" "$@"\n');
    writeFileSync(join(dir, 'chrome'), 'BIN-v1\n'); // VM shape: NO VERSION file
    const b1 = statSync(join(dir, 'chrome'));
    process.env.PUPPETEER_EXECUTABLE_PATH = join(dir, 'google-chrome');
    const before = chromeBuildId(dir);
    assert.match(before, /bin:\d+-\d+-\d+/, 'the bin component carries a ctime part');
    assert.ok(!before.includes('ver:'), 'the VM apt layout has no VERSION file to bind');

    // Linux inode timestamps come from the kernel's COARSE clock (~1 tick, a
    // few ms): a swap inside one tick can keep the same ctime value. Real
    // upgrades take seconds; the test steps over one tick to stay honest and
    // deterministic (sync sleep, no timer handles).
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);

    writeFileSync(join(dir, 'chrome'), 'BIN-v2\n');          // same size, new bytes
    utimesSync(join(dir, 'chrome'), b1.atime, b1.mtime);      // dpkg-restored mtime
    const b2 = statSync(join(dir, 'chrome'));
    assert.ok(b2.ctimeMs > b1.ctimeMs, 'the swap must advance ctime (utimes cannot set it back)');

    const after = chromeBuildId(dir);
    assert.notEqual(before, after, 'a size+mtime-preserving swap must still change the binding (ctime)');
  } finally {
    if (saved === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
    else process.env.PUPPETEER_EXECUTABLE_PATH = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
// --- the shared cache directory is hostile territory (7m7) ------------------
test('cache: a damaged or partial record is a MISS, never a throw (7m7 repro)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bg-cache-'));
  try {
    const partial = join(dir, 'partial.json');
    writeFileSync(partial, ''); // what a reader catches between truncate and write
    assert.equal(readCacheRecord(partial).ok, false);
    writeFileSync(partial, '{"at": "2026'); // half a JSON object
    const bad = readCacheRecord(partial);
    assert.equal(bad.ok, false);
    assert.ok(bad.error.length > 0, 'the miss carries the reason for the log');
    assert.equal(readCacheRecord(join(dir, 'absent.json')).ok, false);
    writeFileSync(partial, JSON.stringify({ at: 'x', evidenceDir: '/tmp/e', results: [{ label: 'build', ok: true }, { label: 'spec.mjs', ok: true }] }));
    const good = readCacheRecord(partial);
    assert.equal(good.ok, true);
    assert.equal(good.record.at, 'x');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- parseable is not PASS (paul-kinlan-me-12g) ------------------------------
test('cache: a parseable record that does not claim passing results is a MISS (12g repro)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bg-cache-'));
  try {
    const f = join(dir, 'shape.json');

    // The 12g repro: hand-written stub, valid JSON, zero specs run.
    writeFileSync(f, JSON.stringify({ at: '2026-11-01T00:00:00.000Z' }));
    let miss = readCacheRecord(f);
    assert.equal(miss.ok, false);
    assert.match(miss.error, /no passing results/);

    // Empty results array: a record of a run that ran nothing.
    writeFileSync(f, JSON.stringify({ at: 'x', results: [] }));
    miss = readCacheRecord(f);
    assert.equal(miss.ok, false);
    assert.match(miss.error, /no passing results/);

    // A FAIL record must never replay green.
    writeFileSync(f, JSON.stringify({ at: 'x', ok: false, results: [{ label: 'spec.mjs', ok: false }] }));
    miss = readCacheRecord(f);
    assert.equal(miss.ok, false);
    assert.match(miss.error, /FAIL record/);

    // One failing result among passing ones: not a PASS record.
    writeFileSync(f, JSON.stringify({ at: 'x', results: [{ label: 'a.mjs', ok: true }, { label: 'b.mjs', ok: false }] }));
    miss = readCacheRecord(f);
    assert.equal(miss.ok, false);

    // Results that are not objects / not arrays.
    writeFileSync(f, JSON.stringify({ at: 'x', results: 'yes' }));
    assert.equal(readCacheRecord(f).ok, false);
    writeFileSync(f, JSON.stringify({ at: 'x', results: [null] }));
    assert.equal(readCacheRecord(f).ok, false);

    // Non-object JSON top levels.
    writeFileSync(f, 'null');
    assert.equal(readCacheRecord(f).ok, false);
    writeFileSync(f, '[1,2]');
    assert.equal(readCacheRecord(f).ok, false);

    // The exact shape writeCacheRecord emits on a real PASS is a HIT.
    writeFileSync(f, JSON.stringify({ at: 'x', evidenceDir: '/tmp/e', results: [{ label: 'build', ok: true, durationMs: 1 }, { label: 'tests/spec.browser.mjs', ok: true, durationMs: 2 }] }));
    const hit = readCacheRecord(f);
    assert.equal(hit.ok, true);
    assert.equal(hit.record.results.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cache: records are written atomically (tmp+rename) and stale tmp litter is swept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bg-cache-'));
  try {
    // Litter a killed run would leave: one stale (>24h) tmp and one fresh tmp
    // (possibly another lane mid-write - must NOT be touched).
    const stale = join(dir, '.oldkey.1.1.tmp');
    const fresh = join(dir, '.newkey.2.2.tmp');
    writeFileSync(stale, 'x');
    writeFileSync(fresh, 'x');
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    utimesSync(stale, old, old);

    const file = writeCacheRecord(dir, 'k1', { at: 'now', results: [{ label: 's', ok: true }] });
    assert.equal(file, join(dir, 'k1.json'));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).results[0].label, 's');
    assert.ok(!readdirSync(dir).some((e) => e.includes('.k1.') && e.endsWith('.tmp')), 'no tmp of this write survives the rename');
    assert.ok(!existsSync(stale), 'the >24h tmp is swept');
    assert.ok(existsSync(fresh), 'a fresh tmp (another lane mid-write) is left alone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan: records skipped paths and the cache fingerprint', () => {
  const p = planFor('content/2020-01-01-post.markdown', 'api/mentions.js');
  assert.equal(p.skipped.length, 1);
  assert.equal(p.skipped[0].path, 'content/2020-01-01-post.markdown');
  assert.ok(p.cache.key && p.cache.key.length === 64, 'a sha256 cache key is recorded');
  assert.equal(p.cache.fingerprint.node, process.version);
});

// --- the cache key binds everything the architect named --------------------
test('cacheKey: identical inputs produce an identical key', () => {
  const selection = selectFromFiles(['api/mentions.js'], manifest, repoRoot);
  const a = cacheKey({ tree: 'abc', selection, manifestRaw, fingerprint });
  const b = cacheKey({ tree: 'abc', selection, manifestRaw, fingerprint });
  assert.equal(a, b);
  assert.equal(a.length, 64);
});

test('cacheKey: a different tree, selection, manifest, or fingerprint invalidates the PASS', () => {
  const selection = selectFromFiles(['api/mentions.js'], manifest, repoRoot);
  const base = cacheKey({ tree: 'abc', selection, manifestRaw, fingerprint });

  const otherTree = cacheKey({ tree: 'abd', selection, manifestRaw, fingerprint });
  assert.notEqual(base, otherTree, 'a new commit must not replay a cached PASS');

  const otherSelection = selectFromFiles(['static/javascripts/share-button.js'], manifest, repoRoot);
  assert.notEqual(base, cacheKey({ tree: 'abc', selection: otherSelection, manifestRaw, fingerprint }), 'a different spec set is a different key');

  assert.notEqual(base, cacheKey({ tree: 'abc', selection, manifestRaw: manifestRaw + ' ', fingerprint }), 'manifest content is bound into the key');

  const otherFingerprint = { ...fingerprint, chrome: 'chrome-999.0.0.0' };
  assert.notEqual(base, cacheKey({ tree: 'abc', selection, manifestRaw, fingerprint: otherFingerprint }), 'the browser build is bound into the key');
});

test('cacheKey: changing a selected spec within the same delta changes the key', () => {
  // Two deltas that touch the same file but select different spec sets must not
  // share a PASS. (Mentions vs share-button select disjoint specs.)
  const s1 = selectFromFiles(['api/mentions.js'], manifest, repoRoot);
  const s2 = selectFromFiles(['api/mentions.js', 'static/javascripts/share-button.js'], manifest, repoRoot);
  const k1 = cacheKey({ tree: 'abc', selection: s1, manifestRaw, fingerprint });
  const k2 = cacheKey({ tree: 'abc', selection: s2, manifestRaw, fingerprint });
  assert.notEqual(k1, k2);
});

// --- fingerprint binds the runner sources ----------------------------------
test('fingerprint: binds the runner, selector, evidence helper, wrapper and workflow sources', () => {
  for (const key of ['runner', 'selector', 'evidence', 'wrapper', 'workflow', 'node', 'puppeteer', 'chrome']) {
    assert.ok(key in fingerprint, `fingerprint must bind ${key}`);
    assert.ok(typeof fingerprint[key] === 'string' && fingerprint[key].length > 0, `${key} must be a non-empty value`);
  }
});
