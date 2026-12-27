import type { ApiRequest, ApiResponse } from '../lib/http.js';

export const MAX_RESPONSE_ROWS = 100;

// Admission budget for reads (paul-kinlan-me-60e8). A 200 is cached for a minute,
// so only a cache miss reaches this handler and spends budget. Query strings make
// distinct cache entries, which is why the misses still need a bound.
export const MAX_PAGE_READS_PER_MINUTE = 120;

export interface UserAgentCounters {
  admit(budgets: { key: string; max: number }[]): Promise<boolean>;
  listUserAgents(limit: number): Promise<{ complete: boolean; rows: [string, number][] }>;
}

const refuse = (res: ApiResponse, status: number, error: string) => {
  // Never cacheable: a stored refusal would outlive the minute it applies to.
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.status(status).json({ error });
};

/**
 * Returns the User-Agents that visited in the last minute as [User-Agent, count]
 * rows, busiest first. X-Sampling-Policy says whether the list is all of them.
 * lib/counter-store.js owns the counting rules and their limits.
 */
export function createUserAgentsHandler(counters: UserAgentCounters) {
  return async function userAgentsHandler(_req: ApiRequest, res: ApiResponse): Promise<void> {
    let list: { complete: boolean; rows: [string, number][] };
    try {
      if (!await counters.admit([{ key: "uapage", max: MAX_PAGE_READS_PER_MINUTE }])) {
        res.setHeader("Retry-After", "60");
        refuse(res, 429, "Too many requests");
        return;
      }
      list = await counters.listUserAgents(MAX_RESPONSE_ROWS);
    } catch (error: any) {
      // Fail closed: a storage error must not be cached as an empty list
      // (paul-kinlan-me-6xr).
      console.log(error?.message || error);
      refuse(res, 503, "Temporary storage error");
      return;
    }

    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=120");
    res.setHeader("X-Sampling-Policy", list.complete ? "exhaustive" : "bounded-sample-100");
    res.status(200).json(list.rows);
  };
}
