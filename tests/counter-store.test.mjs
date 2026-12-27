// The rules of the short-lived counters (lib/counter-store.js), run against a
// real SQLite database: the per-minute budgets, and the User-Agent statistics
// with their quota on new entries (ADR paul-kinlan-me-7wx).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { BUDGET_TTL_SECONDS, MAX_NEW_UA_PER_MINUTE, MAX_UA_BYTES, MAX_UA_COUNT, UA_TTL_SECONDS } from '../lib/counter-store.js';
import { LAST_MS_OF_A_MINUTE, createStore } from './helpers/counter-store.mjs';

const NOW = LAST_MS_OF_A_MINUTE;
const count = (rows, table) => rows(`SELECT count(*) AS n FROM ${table}`)[0].n;

test('a budget admits exactly its maximum per minute, then a new minute admits again', () => {
  const { store } = createStore();
  const budget = [{ key: 'card', max: 3 }];
  const inOneMinute = Array.from({ length: 5 }, () => store.admit(budget, NOW));
  assert.deepEqual(inOneMinute, [true, true, true, false, false]);
  assert.equal(store.admit(budget, NOW + 1), true, 'one millisecond later is the next minute');
});

test('budgets are checked in order, so a refused global budget creates no per-caller row', () => {
  const { store, rows } = createStore();
  for (let i = 0; i < 200; i++) store.admit([{ key: 'all', max: 10 }, { key: `all:${i}`, max: 2 }], NOW);
  assert.equal(count(rows, 'budgets'), 11, 'the global row and the ten callers it admitted');
});

test('a refused request writes nothing', () => {
  const { store, rows } = createStore();
  store.admit([{ key: 'card', max: 1 }], NOW);
  const before = rows('SELECT * FROM budgets');
  for (let i = 0; i < 50; i++) assert.equal(store.admit([{ key: 'card', max: 1 }], NOW), false);
  assert.deepEqual(rows('SELECT * FROM budgets'), before);
});

test('budget rows are deleted once they expire', () => {
  const { store, rows } = createStore();
  store.admit([{ key: 'old', max: 1 }], NOW);
  const later = NOW + BUDGET_TTL_SECONDS * 1000;
  store.admit([{ key: 'new', max: 1 }], later - 1);
  assert.equal(count(rows, 'budgets'), 2);
  store.admit([{ key: 'new', max: 5 }], later);
  assert.equal(rows("SELECT * FROM budgets WHERE key LIKE 'old:%'").length, 0);
});

test('1000 new User-Agents in one minute store at most the quota', () => {
  const { store, rows } = createStore();
  const counted = Array.from({ length: 1000 }, (_, i) => store.countUserAgent(`bot/${i}`, NOW));
  assert.equal(counted.filter(Boolean).length, MAX_NEW_UA_PER_MINUTE);
  assert.equal(count(rows, 'user_agents'), MAX_NEW_UA_PER_MINUTE);
});

test('a known User-Agent keeps counting after the quota is spent; a new one does not', () => {
  const { store } = createStore();
  for (let i = 0; i < MAX_NEW_UA_PER_MINUTE; i++) store.countUserAgent(`bot/${i}`, NOW);
  assert.equal(store.countUserAgent('bot/0', NOW), true);
  assert.equal(store.countUserAgent('late/1', NOW), false);
  assert.deepEqual(store.listUserAgents(1, NOW).rows, [['bot/0', 2]]);
  assert.equal(store.countUserAgent('late/1', NOW + 1), true, 'the next minute has a new quota');
});

test('a count covers the 60 seconds after first sight and is not extended by visits', () => {
  const { store } = createStore();
  store.countUserAgent('browser', NOW);
  store.countUserAgent('browser', NOW + 59_000);
  const expiry = NOW + UA_TTL_SECONDS * 1000;
  assert.deepEqual(store.listUserAgents(10, expiry - 1).rows, [['browser', 2]]);
  assert.deepEqual(store.listUserAgents(10, expiry).rows, []);
});

test('missing and oversized User-Agents are not stored; the limit is in UTF-8 bytes', () => {
  const { store, rows } = createStore();
  for (const ua of ['', null, undefined, 'a'.repeat(MAX_UA_BYTES + 1), 'é'.repeat(MAX_UA_BYTES / 2 + 1)]) {
    assert.equal(store.countUserAgent(ua, NOW), false);
  }
  assert.equal(count(rows, 'user_agents'), 0);
  assert.equal(count(rows, 'budgets'), 0, 'and they spend no quota');
  assert.equal(store.countUserAgent('é'.repeat(MAX_UA_BYTES / 2), NOW), true);
});

test('one client cannot push a published count past the ceiling (paul-kinlan-me-1vhf)', () => {
  const { store } = createStore();
  for (let i = 0; i < MAX_UA_COUNT - 1; i++) store.countUserAgent('loop', NOW);
  assert.deepEqual(store.listUserAgents(1, NOW).rows, [['loop', MAX_UA_COUNT - 1]], 'exact below the ceiling');
  for (let i = 0; i < 50; i++) assert.equal(store.countUserAgent('loop', NOW), true);
  assert.deepEqual(store.listUserAgents(1, NOW).rows, [['loop', MAX_UA_COUNT]]);
});

test('the list is busiest first and says whether it is complete', () => {
  const { store } = createStore();
  for (const [ua, visits] of [['low', 1], ['high', 3], ['mid', 2]]) {
    for (let i = 0; i < visits; i++) store.countUserAgent(ua, NOW);
  }
  assert.deepEqual(store.listUserAgents(3, NOW), { complete: true, rows: [['high', 3], ['mid', 2], ['low', 1]] });
  assert.deepEqual(store.listUserAgents(2, NOW), { complete: false, rows: [['high', 3], ['mid', 2]] });
});
