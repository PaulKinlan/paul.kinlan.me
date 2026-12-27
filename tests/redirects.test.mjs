import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { redirectFor } from '../lib/redirects.js';

const SITE = 'https://paul.kinlan.me';

test('the other domains redirect to the same page on paul.kinlan.me', () => {
  for (const [host, status] of [['kinlan.me', 308], ['www.kinlan.me', 308], ['kinlan.co.uk', 301], ['www.kinlan.co.uk', 301]]) {
    assert.deepEqual(redirectFor(`https://${host}/a-post/?q=1`), { location: `${SITE}/a-post/?q=1`, status }, host);
    assert.equal(redirectFor(`http://${host}/`).location, `${SITE}/`, `${host} over http`);
  }
});

test('old URL shapes redirect to the current ones and keep the query', () => {
  for (const [from, to] of [
    ['/amp/a-post/', '/a-post/'],
    ['/2012/05/a-post.html', '/a-post/'],
    ['/atom.xml', '/index.xml'],
    ['/atom.xml?x=1', '/index.xml?x=1']
  ]) {
    assert.deepEqual(redirectFor(SITE + from), { location: SITE + to, status: 308 }, from);
  }
});

test('current URLs are not redirected', () => {
  for (const path of ['/', '/a-post/', '/amp/', '/index.xml', '/paul', '/2012/a-post.html']) {
    assert.equal(redirectFor(SITE + path), null, path);
  }
});

test('a crafted path cannot redirect to another host', () => {
  for (const path of ['/amp//evil.example/', '/amp/\\evil.example/', '/2012/05//evil.example.html']) {
    assert.equal(new URL(redirectFor(SITE + path).location).host, 'paul.kinlan.me', path);
  }
});
