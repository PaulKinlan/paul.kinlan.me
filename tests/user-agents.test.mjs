// /api/user-agents: what it publishes, and its per-minute read budget
// (paul-kinlan-me-60e8). The counting rules are in tests/counter-store.test.mjs.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { MAX_PAGE_READS_PER_MINUTE, MAX_RESPONSE_ROWS, createUserAgentsHandler } from '../api/user-agents.ts';
import { createCounters } from './helpers/counter-store.mjs';

const get = async (counters) => {
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
  await createUserAgentsHandler(counters)({}, res);
  return res;
};

test('publishes every User-Agent with its count, busiest first', async () => {
  const counters = createCounters();
  await counters.countUserAgent('Googlebot/2.1');
  await counters.countUserAgent('Mozilla/5.0');
  await counters.countUserAgent('Mozilla/5.0');

  const res = await get(counters);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, [['Mozilla/5.0', 2], ['Googlebot/2.1', 1]]);
  assert.equal(res.headers['cache-control'], 'public, s-maxage=60, stale-while-revalidate=120');
  assert.equal(res.headers['x-sampling-policy'], 'exhaustive');
});

test('no visitors is an empty list', async () => {
  const res = await get(createCounters());
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, []);
});

test('more User-Agents than the response holds is marked as a sample', async () => {
  const counters = createCounters();
  for (let i = 0; i < MAX_RESPONSE_ROWS; i++) await counters.countUserAgent(`a/${i}`);
  assert.equal((await get(counters)).headers['x-sampling-policy'], 'exhaustive', 'exactly full is still all of them');

  counters.now += 1; // a new minute, with a new quota for new User-Agents
  await counters.countUserAgent('b/1');
  const res = await get(counters);
  assert.equal(res.body.length, MAX_RESPONSE_ROWS);
  assert.equal(res.headers['x-sampling-policy'], 'bounded-sample-100');
});

test('reads over the budget are a 429 that lists nothing and is not cached', async () => {
  const counters = createCounters();
  let lists = 0;
  const list = counters.listUserAgents;
  counters.listUserAgents = (limit) => { lists += 1; return list(limit); };
  for (let i = 0; i < MAX_PAGE_READS_PER_MINUTE; i++) assert.equal((await get(counters)).statusCode, 200);

  const refused = await get(counters);
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['retry-after'], '60');
  assert.match(refused.headers['cache-control'], /no-store/);
  assert.equal(lists, MAX_PAGE_READS_PER_MINUTE);

  counters.now += 1;
  assert.equal((await get(counters)).statusCode, 200, 'the next minute has a new budget');
});

test('a storage failure is a 503 that is not cached (paul-kinlan-me-6xr)', async () => {
  const unreachable = createCounters();
  unreachable.failing = true;
  const listFails = createCounters();
  listFails.listUserAgents = async () => { throw new Error('counters unavailable'); };
  for (const counters of [unreachable, listFails]) {
    const res = await get(counters);
    assert.equal(res.statusCode, 503);
    assert.match(res.headers['cache-control'], /no-store/);
    assert.deepEqual(res.body, { error: 'Temporary storage error' });
  }
});
