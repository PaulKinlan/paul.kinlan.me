import { DurableObject, env } from 'cloudflare:workers';

import { CounterStore } from '../lib/counter-store.js';

/** One object holds every counter: see lib/counter-store.js for why. */
export class Counters extends DurableObject<Env> {
  readonly #store: CounterStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new CounterStore(ctx.storage.sql);
  }

  admit(budgets: { key: string; max: number }[]) {
    return this.#store.admit(budgets);
  }

  countUserAgent(ua: string) {
    return this.#store.countUserAgent(ua);
  }

  listUserAgents(limit: number) {
    return this.#store.listUserAgents(limit);
  }
}

interface CounterCalls {
  admit(budgets: { key: string; max: number }[]): Promise<boolean>;
  countUserAgent(ua: string): Promise<boolean>;
  listUserAgents(limit: number): Promise<{ complete: boolean; rows: [string, number][] }>;
}

// Typed by hand: TypeScript cannot finish expanding the RPC type of these rows
// (TS2589).
const stub = () => (env.COUNTERS as unknown as { getByName(name: string): CounterCalls }).getByName('site');

/** What the handlers in api/ are given. */
export const counters: CounterCalls = {
  admit: async (budgets) => stub().admit(budgets),
  countUserAgent: async (ua) => stub().countUserAgent(ua),
  listUserAgents: async (limit) => stub().listUserAgents(limit)
};
