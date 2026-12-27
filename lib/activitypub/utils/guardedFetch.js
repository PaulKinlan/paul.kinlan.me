/**
 * One validation boundary for outbound federation requests.
 *
 * Every URL on the federation surface that comes from a remote actor is
 * attacker-controlled: actor ids, inboxes, key ids, mention sources. A raw
 * `fetch()` to one of those is an SSRF primitive (the cron in
 * `lib/activitypub/sendNote.ts` used to POST signed activities to whatever inbox
 * a follower had registered).
 *
 * Rules enforced here, in this order, before a socket is opened:
 *   1. `https:` only, no credentials in the URL (`user:pass@`);
 *   2. a literal IP host must be global unicast - private, loopback, link-local,
 *      CGNAT, documentation and multicast ranges are refused;
 *   3. a hostname must resolve, and *every* answer must be global unicast;
 *   4. the connection itself cannot reach a private address. Name resolution for
 *      the connect belongs to the Workers runtime, which refuses private,
 *      loopback and link-local destinations; the check in (3) runs first so the
 *      refusal is explicit and a follower record can be pruned on it. This guard is
 *      therefore complete on Workers only: elsewhere a hostname could resolve to a
 *      public address during the check and a private one during the connect;
 *   5. redirects are not followed - a public host must not be able to bounce the
 *      request to an internal one;
 *   6. a timeout and a response size cap are always applied.
 *
 * Callers must never call `fetch()` directly on federation data: go through
 * `guardedFetch()`, or `isSafeFederationUrl()` when only the URL needs checking.
 * This is a plain ESM module (like lib/escape.js) so that tests can run it with
 * `node --test`; the TypeScript handlers import it as `./guardedFetch.js`.
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** @type {BlockList} */
const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]
]) blocked.addSubnet(network, prefix, 'ipv4');
// Only global-unicast IPv6 is eligible. Exclude documentation, transition and
// special-purpose allocations that can tunnel traffic to private networks.
for (const [network, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16]
]) blocked.addSubnet(network, prefix, 'ipv6');

/** @type {BlockList} */
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

/**
 * True only for global-unicast addresses, the ones a federation peer can live at.
 * @param {string} address
 * @returns {boolean}
 */
export function isPublicIpAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

/** Thrown when a target fails validation; carries a short machine-readable reason. */
export class BlockedRequestError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(`guarded-fetch: blocked request (${reason})`);
    this.name = 'BlockedRequestError';
    /** @type {string} */
    this.reason = reason;
  }
}

/**
 * Structural checks only - no DNS. Cheap enough to run on every stored value
 * (e.g. at follow-acceptance time) and to decide whether a follower record is
 * worth pruning.
 * @param {string | URL} value
 * @returns {boolean}
 */
export function isSafeFederationUrl(value) {
  let url;
  try {
    url = value instanceof URL ? value : new URL(String(value));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) return false;
  if (isIP(hostname)) return isPublicIpAddress(hostname);
  return true;
}

/**
 * Resolve a hostname, refusing it unless every answer is global unicast.
 * @param {string} hostname
 * @returns {Promise<{ address: string, family: number }>}
 */
export async function resolvePublicAddress(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(host);
  if (literal) {
    if (!isPublicIpAddress(host)) throw new BlockedRequestError('private-address');
    return { address: host, family: literal };
  }
  const answers = await lookup(host, { all: true });
  if (!answers.length) throw new BlockedRequestError('unresolvable-host');
  if (answers.some(({ address }) => !isPublicIpAddress(address))) throw new BlockedRequestError('private-address');
  return { address: answers[0].address, family: answers[0].family };
}

/**
 * Acceptance policy for a follower's inbox: the structural check PLUS a DNS
 * check, so a name that resolves to a private address is refused where the
 * follower record would be created, not only when a send is attempted. Returns
 * a decision instead of throwing, because the caller's only job on refusal is
 * to not store the follow and not answer with an Accept.
 *
 * `unresolvable-host` is deliberately a refusal too: we cannot show the inbox
 * is public, and a Follow is unauthenticated input from an actor we have only
 * just fetched. The actor can follow again once its name resolves.
 * @param {string | URL | undefined | null} inbox
 * @returns {Promise<{ ok: true, url: URL } | { ok: false, reason: string }>}
 */
export async function validateFollowerInbox(inbox) {
  let url;
  try {
    url = inbox instanceof URL ? inbox : new URL(String(inbox));
  } catch {
    return { ok: false, reason: 'not-a-url' };
  }
  if (!isSafeFederationUrl(url)) return { ok: false, reason: 'unsafe-url' };
  try {
    await resolvePublicAddress(url.hostname);
  } catch (error) {
    return { ok: false, reason: error instanceof BlockedRequestError ? error.reason : 'unresolvable-host' };
  }
  return { ok: true, url };
}

/**
 * @typedef {object} GuardedRequestInit
 * @property {string} [method]
 * @property {Record<string, string>} [headers]
 * @property {string} [body]
 * @property {number} [timeoutMs] defaults to 5000
 * @property {number} [maxBytes] defaults to 1 MiB
 */

/**
 * Read a body, giving up as soon as it exceeds the cap.
 * @param {ReadableStream<Uint8Array> | null} stream
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
async function readCapped(stream, maxBytes) {
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of stream ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new BlockedRequestError('response-too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * The only way federation code may make an outbound HTTP request. Returns a
 * `Response` (with a buffered body), throws `BlockedRequestError` when the
 * target fails validation, and never follows a redirect.
 * @param {string | URL} target
 * @param {GuardedRequestInit} [init]
 * @returns {Promise<Response>}
 */
export async function guardedFetch(target, init = {}) {
  if (!isSafeFederationUrl(target)) throw new BlockedRequestError('unsafe-url');
  const url = target instanceof URL ? target : new URL(String(target));
  await resolvePublicAddress(url.hostname);

  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers: init.headers,
    body: init.body,
    // A public peer must not be able to redirect us to a private one.
    redirect: 'manual',
    signal: AbortSignal.timeout(init.timeoutMs ?? 5000)
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new BlockedRequestError('redirect-not-followed');
  }
  const body = await readCapped(response.body, init.maxBytes ?? 1024 * 1024);
  // Response only accepts a null body for these.
  const nullBody = response.status === 204 || response.status === 205;
  return new Response(nullBody ? null : body, { status: response.status, statusText: response.statusText });
}
