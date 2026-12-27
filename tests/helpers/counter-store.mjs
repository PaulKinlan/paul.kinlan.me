// The real CounterStore over an in-memory SQLite database, for tests of the
// admission budgets. node:sqlite stands in for the Durable Object's SqlStorage.
import { DatabaseSync } from 'node:sqlite';

import { CounterStore } from '../../lib/counter-store.js';

// 2026-07-01T12:00:59.999Z: any delay at all crosses into the next minute.
export const LAST_MS_OF_A_MINUTE = Date.UTC(2026, 6, 1, 12, 0, 59, 999);

export const createStore = () => {
  const db = new DatabaseSync(':memory:');
  const rows = (query, bindings) => db.prepare(query).all(...bindings);
  // SqlStorage runs a statement on exec(), whether or not its rows are read.
  const sql = {
    exec: (query, ...bindings) => {
      const result = rows(query, bindings);
      return { toArray: () => result };
    }
  };
  return { store: new CounterStore(sql), rows: (query, ...bindings) => rows(query, bindings) };
};

// What a handler is given, on a clock the test controls. `calls` records every
// admission request, and setting `failing` makes the store unreachable.
export const createCounters = ({ now = LAST_MS_OF_A_MINUTE } = {}) => {
  const { store, rows } = createStore();
  const counters = {
    now,
    failing: false,
    calls: [],
    budgetKeys: () => rows('SELECT key FROM budgets ORDER BY key').map(({ key }) => key),
    admit: async (budgets) => {
      counters.calls.push(budgets);
      if (counters.failing) throw new Error('counters unavailable');
      return store.admit(budgets, counters.now);
    },
    countUserAgent: async (ua) => store.countUserAgent(ua, counters.now),
    listUserAgents: async (limit) => store.listUserAgents(limit, counters.now)
  };
  return counters;
};
