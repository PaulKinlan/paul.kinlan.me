// Guards for the dependency tree. Reads only committed files (package.json,
// package-lock.json), plus node_modules when present, so it is order-independent
// and never red on a machine that has not installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));

test('direct dependencies are never wildcards (paul-kinlan-me-ajt)', () => {
  for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.match(range, /^[\^~]?\d+\.\d+\.\d+/, `${name} floats on ${range}`);
  }
});

// Every copy of a package in the lockfile, whatever its path (paul-kinlan-me-kxog):
// `lock.packages` for the npm 7+ view, and the legacy `dependencies` mirror for
// npm 6 readers. Asserting on the hoisted entry alone leaves a nested copy
// invisible (paul-kinlan-me-2eu).
function lockEntriesNamed(lockfile, name) {
  const entries = Object.entries(lockfile.packages ?? {})
    .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`));
  function visit(dependencies, prefix = '') {
    for (const [entryName, entry] of Object.entries(dependencies ?? {})) {
      const path = `${prefix}${entryName}`;
      if (entryName === name) entries.push([`dependencies.${path}`, entry]);
      visit(entry.dependencies, `${path}.dependencies.`);
    }
  }
  visit(lockfile.dependencies);
  return entries;
}

// Lockfile SHAPE guard for bead paul-kinlan-me-3oki.
//
// package-lock.json is lockfileVersion 2: `packages` is the npm 7+ view and the
// legacy `dependencies` map is kept for npm 6 readers. npm writes an override's
// range into the legacy map too, so drift between the two is expected - but ONLY for
// a parent the override actually applies to. Regenerating the lockfile once let a
// nested semver override leak onto @mapbox/node-pre-gyp (an unrelated package left
// on ^7.3.5) and turned that entry's nested version into a tarball URL.
//
// Both shapes are pinned here rather than the one line that was wrong, so the
// next regeneration cannot reintroduce them somewhere else.
const legacyEntries = (() => {
  const found = [];
  const walk = (deps, prefix) => {
    for (const [name, entry] of Object.entries(deps ?? {})) {
      found.push([`${prefix}node_modules/${name}`, entry]);
      if (entry.dependencies) walk(entry.dependencies, `${prefix}node_modules/${name}/`);
    }
  };
  walk(lock.dependencies ?? {}, '');
  return found;
})();

test('every legacy lockfile entry carries a semver version, never a tarball URL', () => {
  const offenders = legacyEntries
    .filter(([, entry]) => typeof entry.version === 'string' && entry.version.includes('://'))
    .map(([path, entry]) => `${path} -> ${entry.version}`);
  assert.deepEqual(offenders, [], `legacy dependencies map versions that are not a semver: ${offenders.join(', ')}`);
});

// Resolve a legacy entry's dependency the way npm does: a nested entry first,
// then the nearest hoisted one.
//
// The legacy `dependencies` map is keyed by BARE package name, while parentPath is
// a packages-style path (`node_modules/@mapbox/node-pre-gyp`), so indexing it with
// parentPath was always undefined and every nested legacy version was skipped -
// which made the misdescribe check below blind to exactly the corruption it exists
// for (paul-kinlan-me-vyjx). Looking the parent up by its bare name is not enough
// either: two different nested parents can share a name (bin-version's execa is not
// the hoisted execa), so the path is descended segment by segment, the way npm's
// legacy tree nests.
const legacyDependenciesAt = (lockfile, packagesPath) => {
  let node = { dependencies: lockfile.dependencies ?? {} };
  const normalised = packagesPath.replace(/^node_modules\//, '');
  for (const segment of normalised.split('/node_modules/').filter(Boolean)) {
    node = node.dependencies?.[segment];
    if (!node) return undefined;
  }
  return node.dependencies;
};

const resolveLegacy = (parentPath, name, lockfile = lock) => {
  const nested = legacyDependenciesAt(lockfile, parentPath)?.[name]?.version;
  if (typeof nested === 'string' && !nested.includes('://')) return nested;
  let base = parentPath;
  while (base) {
    const candidate = `${base}/node_modules/${name}`;
    const entry = lockfile.packages?.[candidate];
    if (entry?.version) return entry.version;
    const index = base.lastIndexOf('/node_modules/');
    base = index === -1 ? '' : base.slice(0, index);
  }
  return lockfile.packages?.[`node_modules/${name}`]?.version;
};

test('resolveLegacy reads the nested legacy version, so a corrupted one is visible (paul-kinlan-me-vyjx)', () => {
  // This bead's own repro: the nested legacy version drifts to 6.3.1 while the
  // declared range stays ^7.3.5. Before the fix resolveLegacy never looked at the
  // nested entry (the legacy map is keyed by bare name), returned the hoisted
  // 7.3.8 and the misdescribe check above stayed green.
  const corrupted = {
    packages: { 'node_modules/semver': { version: '7.3.8' } },
    dependencies: {
      '@mapbox/node-pre-gyp': {
        version: '1.0.11',
        requires: { semver: '^7.3.5' },
        dependencies: { semver: { version: '6.3.1' } },
      },
    },
  };
  assert.equal(resolveLegacy('node_modules/@mapbox/node-pre-gyp', 'semver', corrupted), '6.3.1',
    'the nested legacy version must win, or the corruption is invisible');

  const hoistedOnly = { packages: { 'node_modules/semver': { version: '7.3.8' } }, dependencies: {} };
  assert.equal(resolveLegacy('node_modules/@mapbox/node-pre-gyp', 'semver', hoistedOnly), '7.3.8',
    'with no nested entry the hoisted version still resolves');

  const notAVersion = {
    packages: { 'node_modules/semver': { version: '7.3.8' } },
    dependencies: { '@mapbox/node-pre-gyp': { dependencies: { semver: { version: 'https://registry.test/semver.tgz' } } } },
  };
  assert.equal(resolveLegacy('node_modules/@mapbox/node-pre-gyp', 'semver', notAVersion), '7.3.8',
    'a tarball URL in the nested entry is not a version and must not be returned');
});

test('every legacy requires range is satisfied by the version it resolves to',
  { skip: !existsSync(new URL('../node_modules/semver/package.json', import.meta.url)) },
  async () => {
    // The reported defect (paul-kinlan-me-3oki) was a range that no longer describes
    // what is installed: node-pre-gyp's legacy entry said ^6.3.1 while its nested
    // semver was 7.3.8. A lockfile may carry a *different* range from the declared
    // one (npm writes an override's range there), but it must still describe the
    // resolution, or an npm 6 reader installs something the lock does not contain.
    const semver = (await import('semver')).default ?? (await import('semver'));
    const unexplained = [];
    for (const [path, entry] of legacyEntries) {
      for (const [name, range] of Object.entries(entry.requires ?? {})) {
        const resolved = resolveLegacy(path, name);
        if (!resolved || typeof range !== 'string' || !semver.valid(resolved)) continue;
        if (typeof range !== 'string' || !semver.validRange(range)) continue;
        if (!semver.satisfies(resolved, range)) {
          unexplained.push(`${path} requires ${name}@${range} but resolves ${resolved}`);
        }
      }
    }
    assert.deepEqual(unexplained, [], `legacy ranges that misdescribe the resolution: ${unexplained.join('; ')}`);
  });

// Guard for bead paul-kinlan-me-xn32. picomatch 2.3.1 is affected by
// GHSA-3v7f-55p6-f55p (method injection through POSIX character classes) and
// GHSA-c2c7-rcm5-vvqj (ReDoS through extglob quantifiers). tailwindcss brings it in
// through fast-glob -> micromatch at build time.
//
// The override is deliberately SCOPED to micromatch: tinyglobby, where present,
// requires picomatch ^4.0.4, and a blanket "^2.3.2" would drag that copy back
// across a major.
function semverParts(version) {
  const match = /^\^?(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  return match ? match.slice(1).map(Number) : null;
}

function isPatchedPicomatch(version) {
  const parts = semverParts(version);
  if (!parts) return false;
  const [major, minor, patch] = parts;
  if (major === 2) return minor > 3 || (minor === 3 && patch >= 2);
  if (major === 4) return minor > 0 || patch >= 4;
  return major > 4; // 3.x never shipped; anything higher is patched too
}

test('picomatch is pinned >= 2.3.2 without downgrading the 4.x copies (GHSA-3v7f-55p6-f55p)', () => {
  assert.equal(pkg.overrides?.['micromatch']?.picomatch, '^2.3.2',
    'package.json must carry the micromatch-scoped picomatch override at ^2.3.2');
  assert.equal(pkg.overrides?.picomatch, undefined,
    'the picomatch override must stay scoped to micromatch: tinyglobby needs ^4.0.4');

  // micromatch 4.0.8 legitimately declares ^2.3.1 in its own manifest, so the
  // declared range is not the thing to assert on - the resolved version is (below).
  // The pin works by override, which is why the lockfile copy is what matters.

  const picomatchEntries = lockEntriesNamed(lock, 'picomatch');
  assert.ok(picomatchEntries.some(([path]) => path === 'node_modules/picomatch'), 'hoisted picomatch in lockfile');
  for (const [path, entry] of picomatchEntries) {
    assert.ok(isPatchedPicomatch(entry.version), `${path}: picomatch >= 2.3.2 (or >= 4.0.4), got ${entry.version}`);
  }
  if (existsSync(new URL('../node_modules/picomatch/package.json', import.meta.url))) {
    const installed = JSON.parse(readFileSync(new URL('../node_modules/picomatch/package.json', import.meta.url), 'utf8'));
    assert.ok(isPatchedPicomatch(installed.version), `installed picomatch >= 2.3.2, got ${installed.version}`);
  }
});

test('the picomatch floor rejects 2.3.1 and every copy a nested lock entry could hide', () => {
  // Both directions of the boundary: 2.3.2/4.0.4 are the first patched releases in
  // their lines, and 2.3.1 is the affected one this repo actually resolved.
  for (const version of ['2.3.1', '^2.3.1', '2.3.0', '2.2.3', '1.0.0', '4.0.3', '', undefined]) {
    assert.equal(isPatchedPicomatch(version), false, `${version} must not count as patched`);
  }
  for (const version of ['2.3.2', '^2.3.2', '2.3.3', '2.4.0', '4.0.4', '4.1.0', '5.0.0']) {
    assert.equal(isPatchedPicomatch(version), true, `${version} must count as patched`);
  }

  // A nested vulnerable copy is what a future lockfile refresh would hide: the
  // hoisted entry can be patched while micromatch's own copy is not.
  const nested = {
    packages: {
      'node_modules/picomatch': { version: '2.3.2' },
      'node_modules/fast-glob/node_modules/micromatch/node_modules/picomatch': { version: '2.3.1' },
    },
    dependencies: { micromatch: { dependencies: { picomatch: { version: '2.3.1' } } } },
  };
  const paths = lockEntriesNamed(nested, 'picomatch').map(([path]) => path);
  assert.deepEqual(paths.sort(), [
    'dependencies.micromatch.dependencies.picomatch',
    'node_modules/fast-glob/node_modules/micromatch/node_modules/picomatch',
    'node_modules/picomatch',
  ]);
  const unpatched = lockEntriesNamed(nested, 'picomatch')
    .filter(([, entry]) => !isPatchedPicomatch(entry.version))
    .map(([path]) => path);
  assert.equal(unpatched.length, 2, 'the nested and legacy copies must be seen and rejected');
});
