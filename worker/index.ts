import { WorkerEntrypoint } from 'cloudflare:workers';

import actor from '../api/activitypub/actor.js';
import authorizeInteraction from '../api/activitypub/authorize_interaction.js';
import followers from '../api/activitypub/followers.js';
import following from '../api/activitypub/following.js';
import inbox from '../api/activitypub/inbox.js';
import { createRenderHandler } from '../api/activitypub-html/render.js';
import { createCardHandler } from '../api/card.js';
import mentions from '../api/mentions.js';
import nodeinfo from '../api/nodeinfo/2.1.js';
import { createUserAgentsHandler } from '../api/user-agents.js';
import wellKnownNodeinfo from '../api/well-known/nodeinfo.js';
import webIdentity from '../api/well-known/web-identity.js';
import webfinger from '../api/well-known/webfinger.js';
import { sendLatestNote } from '../lib/activitypub/sendNote.js';
import { type ApiHandler, runHandler } from '../lib/http.js';
import { redirectFor } from '../lib/redirects.js';
import { ACTIVITY_JSON, headersFor } from '../lib/site-headers.js';
import { counters } from './counters.js';

export { Counters } from './counters.js';

type Route = (request: Request) => Promise<Response>;

const api = (handler: ApiHandler): Route => (request) => runHandler(handler, request);

const ROUTES = new Map<string, Route>([
  ['/paul', api(actor)],
  ['/following', api(following)],
  ['/inbox', api(inbox)],
  ['/authorize_interaction', api(authorizeInteraction)],
  ['/nodeinfo/2.1', api(nodeinfo)],
  ['/.well-known/nodeinfo', api(wellKnownNodeinfo)],
  ['/.well-known/web-identity', api(webIdentity)],
  ['/.well-known/webfinger', api(webfinger)]
]);

// Routes whose responses set s-maxage. They cost a render or a Firestore read, so
// they run behind Workers Cache, and their per-minute budgets count misses only.
const CACHED_ROUTES = new Map<string, Route>([
  ['/followers', api(followers)],
  ['/api/activitypub-html/render', api(createRenderHandler(counters))],
  ['/api/card', createCardHandler(counters)],
  ['/api/mentions', api(mentions)],
  ['/api/user-agents', api(createUserAgentsHandler(counters))]
]);

// The API files were also reachable with their extension, and posts link to them
// that way.
const routeKey = (pathname: string) =>
  pathname.startsWith('/api/') ? pathname.replace(/\.(js|tsx?)$/, '') : pathname;

/** wrangler.jsonc enables Workers Cache for this entrypoint only. */
export class CachedApi extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const response = CACHED_ROUTES.get(routeKey(new URL(request.url).pathname))!(request);
    // Handlers share an upstream fetch between concurrent requests, so one visitor
    // disconnecting must not cancel it for the others.
    this.ctx.waitUntil(response.catch(() => {}));
    return response;
  }
}

async function outbox(request: Request, env: Env): Promise<Response> {
  // Hugo generates the outbox at build time.
  const asset = await env.ASSETS.fetch(new URL('/outbox.ajson', request.url));
  const response = new Response(asset.body, asset);
  response.headers.set('content-type', ACTIVITY_JSON);
  return response;
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  const key = routeKey(pathname);

  if (CACHED_ROUTES.has(key)) return ctx.exports.CachedApi.fetch(request);

  const handler = ROUTES.get(key);
  if (handler) {
    const response = handler(request);
    ctx.waitUntil(response.catch(() => {}));
    return response;
  }

  if (pathname === '/outbox') return outbox(request, env);

  const asset = await env.ASSETS.fetch(request);
  if (asset.status !== 404) return asset;
  return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export default {
  async fetch(request, env, ctx) {
    const redirect = redirectFor(request.url);
    if (redirect) return Response.redirect(redirect.location, redirect.status);

    const { pathname } = new URL(request.url);
    const userAgent = request.headers.get('user-agent');
    if (userAgent && !pathname.startsWith('/api/')) {
      // A visitor never waits for, or sees an error from, the statistics.
      ctx.waitUntil(counters.countUserAgent(userAgent).catch((error) => console.log(error?.message || error)));
    }

    let response: Response;
    try {
      response = await route(request, env, ctx);
    } catch (error) {
      console.error('Unhandled error', pathname, error);
      response = new Response('Internal error', { status: 500, headers: { 'cache-control': 'no-store' } });
    }
    const secured = new Response(response.body, response);
    for (const [name, value] of Object.entries(headersFor(pathname))) secured.headers.set(name, value);
    return secured;
  },

  // Delivers the newest post to ActivityPub followers. Off unless SEND_NOTES is
  // "on": the last delivered post is recorded in Firestore, so two deployments
  // running this at once would deliver everything twice.
  async scheduled(_controller, env) {
    if (String(env.SEND_NOTES) !== 'on') {
      console.log('Not sending notes: SEND_NOTES is off');
      return;
    }
    const response = await env.ASSETS.fetch('https://paul.kinlan.me/outbox.ajson');
    if (!response.ok) throw new Error(`Could not read the outbox: ${response.status}`);
    await sendLatestNote(await response.json());
  }
} satisfies ExportedHandler<Env>;
