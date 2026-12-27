// The short-lived counters behind the per-minute admission budgets and the
// User-Agent statistics (/api/user-agents).
//
// Every number here lives for a minute or two. They used to be Redis keys driven
// by Lua scripts so that each check-and-increment was atomic. Here the atomicity
// comes from where the code runs: worker/counters.ts wraps this class in one
// Durable Object, which executes a method at a time, and SQLite calls are
// synchronous, so no two requests can read the same count.
//
// `sql` is the Durable Object SqlStorage shape - exec(query, ...bindings) with a
// toArray() on the result - which tests satisfy with node:sqlite.

export const BUDGET_TTL_SECONDS = 120;
export const UA_TTL_SECONDS = 60;
export const MAX_NEW_UA_PER_MINUTE = 100;
export const MAX_UA_BYTES = 512;
// Ceiling on one UA's published count (paul-kinlan-me-1vhf): one client looping
// requests must not be able to drive a published number to any value. Far above
// what organic traffic produces for one UA in 60 seconds, and exact below it.
export const MAX_UA_COUNT = 1000;

const encoder = new TextEncoder();
const minuteOf = (now) => Math.floor(now / 60000);

export class CounterStore {
  #sql;

  constructor(sql) {
    this.#sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS budgets (key TEXT PRIMARY KEY, used INTEGER NOT NULL, expires INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS user_agents (ua TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL)');
  }

  #prune(now) {
    this.#sql.exec('DELETE FROM budgets WHERE expires <= ?', now);
    this.#sql.exec('DELETE FROM user_agents WHERE expires <= ?', now);
  }

  // Spends one unit of `key`'s budget for the current minute; true while the
  // budget lasts. A refused request writes nothing, so a flood costs reads only.
  #spend(key, max, now) {
    const minuteKey = `${key}:${minuteOf(now)}`;
    const [row] = this.#sql.exec('SELECT used FROM budgets WHERE key = ?', minuteKey).toArray();
    if ((row?.used ?? 0) >= max) return false;
    this.#sql.exec(
      'INSERT INTO budgets (key, used, expires) VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET used = used + 1',
      minuteKey, now + BUDGET_TTL_SECONDS * 1000
    );
    return true;
  }

  // Admits a request only if every budget has room, checked in order. Put a
  // global budget first: a budget keyed by caller input is then only ever created
  // inside it, which bounds how many keys a caller can mint (paul-kinlan-me-cu3).
  admit(budgets, now = Date.now()) {
    this.#prune(now);
    return budgets.every(({ key, max }) => this.#spend(key, max, now));
  }

  // Counts one visit. New User-Agents are quota'd per minute (ADR
  // paul-kinlan-me-7wx); a User-Agent that is already counted keeps counting after
  // the quota is spent. Returns whether the visit is represented in the table.
  countUserAgent(ua, now = Date.now()) {
    // Bytes, not characters: the cap bounds storage.
    if (!ua || encoder.encode(ua).length > MAX_UA_BYTES) return false;
    this.#prune(now);
    const [row] = this.#sql.exec('SELECT count FROM user_agents WHERE ua = ?', ua).toArray();
    if (row) {
      // The expiry is left alone: a count covers the 60 seconds after first sight.
      if (row.count < MAX_UA_COUNT) this.#sql.exec('UPDATE user_agents SET count = count + 1 WHERE ua = ?', ua);
      return true;
    }
    if (!this.#spend('ua', MAX_NEW_UA_PER_MINUTE, now)) return false;
    this.#sql.exec('INSERT INTO user_agents (ua, count, expires) VALUES (?, 1, ?)', ua, now + UA_TTL_SECONDS * 1000);
    return true;
  }

  // The busiest `limit` User-Agents, and whether that is all of them.
  listUserAgents(limit, now = Date.now()) {
    this.#prune(now);
    const rows = this.#sql.exec('SELECT ua, count FROM user_agents ORDER BY count DESC, ua LIMIT ?', limit + 1).toArray();
    return {
      complete: rows.length <= limit,
      rows: rows.slice(0, limit).map(({ ua, count }) => [ua, count])
    };
  }
}
