// Direct contract tests for the shared trusted-host assembly
// (lib/activitypub/utils/trustedHosts.js) - the one allowlist both federation
// surfaces consume: api/activitypub/inbox.ts validates the request host with
// it, api/activitypub-html/render.ts restricts the ?url= document key with it
// (paul-kinlan-me-stn4, paul-kinlan-me-tvqu). Environment is saved/restored
// per case so the tests are independent of the machine they run on.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { isTrustedActivityHost, trustedActivityHosts } from '../lib/activitypub/utils/trustedHosts.js';

const withEnv = ({ PUBLIC_ORIGIN }, fn) => {
  const saved = process.env.PUBLIC_ORIGIN;
  const set = (value) => {
    if (value === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = value;
  };
  set(PUBLIC_ORIGIN);
  try {
    fn();
  } finally {
    set(saved);
  }
};

test('the assembly is paul.kinlan.me plus PUBLIC_ORIGIN, read lazily', () => {
  withEnv({ PUBLIC_ORIGIN: undefined }, () => {
    assert.deepEqual([...trustedActivityHosts()].sort(), ['paul.kinlan.me'],
      'with no env, only the canonical host is trusted');
    assert.equal(isTrustedActivityHost('paul.kinlan.me'), true);
    assert.equal(isTrustedActivityHost('preview.example.workers.dev'), false,
      'a deployment host is untrusted unless PUBLIC_ORIGIN names it');
  });

  withEnv({ PUBLIC_ORIGIN: 'https://preview.example.workers.dev' }, () => {
    assert.deepEqual([...trustedActivityHosts()].sort(), ['paul.kinlan.me', 'preview.example.workers.dev'],
      'the deployment host is trusted (a preview serves its own pages, tvqu)');
    assert.equal(isTrustedActivityHost('PREVIEW.example.workers.dev'), true,
      'host matching is case-insensitive');
    assert.equal(isTrustedActivityHost('preview.example.workers.dev:443'), true,
      'a default port on the candidate host is ignored');
  });

  withEnv({ PUBLIC_ORIGIN: 'https://paulkinlan.me:8443' }, () => {
    // Exactly the inbox's assembly: only DEFAULT ports (80/443) are stripped
    // from entries; a custom port stays in the set verbatim.
    assert.deepEqual([...trustedActivityHosts()].sort(), ['paul.kinlan.me', 'paulkinlan.me:8443']);
    // Inherited inbox behaviour, asserted here so the helper cannot drift from
    // it: only DEFAULT ports are stripped on either side, so a bare Host/
    // hostname does NOT match a custom-port entry (getTrustedHost checks the
    // verbatim entry and the default-port-stripped entry, nothing else).
    assert.equal(isTrustedActivityHost('paulkinlan.me'), false,
      'a bare host does not match a custom-port entry, exactly like the inbox');
    assert.equal(isTrustedActivityHost('paulkinlan.me:8443'), true,
      'the verbatim port-bearing entry matches');
  });

  withEnv({ PUBLIC_ORIGIN: 'not-a-url' }, () => {
    assert.deepEqual([...trustedActivityHosts()].sort(), ['paul.kinlan.me'],
      'an unparsable PUBLIC_ORIGIN is ignored, not a crash');
  });
});

test('untrusted hosts and malformed inputs are rejected', () => {
  withEnv({ PUBLIC_ORIGIN: undefined }, () => {
    for (const host of ['evil.example', '', 'paulkinlan.me', 'www.paul.kinlan.me',
      'paul.kinlan.me.evil.example', 'localhost']) {
      assert.equal(isTrustedActivityHost(host), false, `${JSON.stringify(host)} must be untrusted`);
    }
    for (const host of [undefined, null, 123, {}]) {
      assert.equal(isTrustedActivityHost(host), false, `${typeof host} input must be untrusted, not a crash`);
    }
    // Boundary honesty: a SUFFIX match must not let a sibling domain through.
    assert.equal(isTrustedActivityHost('not-paul.kinlan.me'), false);
  });
});
