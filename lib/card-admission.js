// The /api/card rendering budget (paul-kinlan-me-7wgy).
//
// /api/card is a public, unauthenticated route whose whole job is CPU: it lays
// out and rasterises an OpenGraph image per request. The size guards in
// api/card.tsx bound one render; this bounds the rate.
//
// Deliberately a GLOBAL budget, not a per-caller one. A per-caller bucket needs a
// caller identity, and the candidates are headers (spoofable) or the egress IP
// (which every social-crawler fetch shares). The cap sits far above real traffic:
// the site has one card per post, fetched by crawlers and then cached.
//
// A storage failure fails CLOSED (paul-kinlan-me-6xr): an outage must not
// silently restore unbounded rasterisation.
export const MAX_CARDS_PER_MINUTE = 60;

// Returns { admitted: true } | { admitted: false } | { admitted: false,
// unavailable: true }. Never throws: the caller decides the status code.
export async function admitCard(counters) {
  try {
    return { admitted: await counters.admit([{ key: 'card', max: MAX_CARDS_PER_MINUTE }]) };
  } catch (error) {
    console.log(error?.message || error);
    return { admitted: false, unavailable: true };
  }
}
