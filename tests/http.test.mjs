// The adapter between Workers requests and the handlers in api/ (lib/http.ts).
import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { runHandler } from '../lib/http.ts';

const run = (handler, url = '/', init) => runHandler(handler, new Request(`https://paul.kinlan.me${url}`, init));

test('a handler sees the method, the exact path and query, the headers and the body', async () => {
  let seen;
  await run(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen = { method: req.method, url: req.url, type: req.headers['content-type'], body: Buffer.concat(chunks).toString() };
    res.end();
  }, '/inbox?a=%2F', { method: 'POST', body: '{"é":1}', headers: { 'Content-Type': 'application/json' } });
  assert.deepEqual(seen, { method: 'POST', url: '/inbox?a=%2F', type: 'application/json', body: '{"é":1}' });
});

test('a repeated query parameter is an array, a single one a string', async () => {
  let query;
  await run((req, res) => { query = req.query; res.end(); }, '/?a=1&b=2&b=3');
  assert.deepEqual({ ...query }, { a: '1', b: ['2', '3'] });
});

test('a caller cannot choose the host through x-forwarded-host', async () => {
  let headers;
  await run((req, res) => { headers = req.headers; res.end(); }, '/', { headers: { 'x-forwarded-host': 'evil.example' } });
  assert.equal('x-forwarded-host' in headers, false);
});

test('status, headers and JSON reach the response', async () => {
  const response = await run((_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).json({ error: 'busy' });
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await response.json(), { error: 'busy' });
});

test('a stream piped into the response is sent whole, even after the handler returns', async () => {
  const response = await run((_req, res) => { Readable.from(['a', 'b', 'c']).pipe(res); });
  assert.equal(await response.text(), 'abc');
});

test('a handler that returns without answering gives an empty response instead of hanging', async () => {
  const response = await run(() => {});
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
});

test('a 204 has no body, and a throwing handler rejects', async () => {
  assert.equal((await run((_req, res) => { res.status(204).end(); })).body, null);
  await assert.rejects(run(async () => { throw new Error('broken'); }), /broken/);
});
