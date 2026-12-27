// The security headers for every response, in one place.
//
// Two consumers, because Cloudflare serves the two kinds of response differently:
// tools/write-headers.mjs turns the site rules into public/_headers, which covers
// every static file, and worker/index.ts applies headersFor() to what the Worker
// renders itself.
const SHARED = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin'
};

export const SITE_HEADERS = {
  ...SHARED,
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), browsing-topics=(), interest-cohort=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "form-action 'self' https://buttondown.email",
    "script-src 'self' 'unsafe-inline' 'inline-speculation-rules' https://www.googletagmanager.com https://www.google-analytics.com https://cdn.commento.io",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: https:",
    "connect-src 'self' https://www.google-analytics.com https://www.googletagmanager.com https://region1.google-analytics.com",
    'frame-src https://www.youtube-nocookie.com https://www.youtube.com https://buttondown.email https://airhorner.com https://www.val.town',
    "manifest-src 'self'",
    'upgrade-insecure-requests'
  ].join('; ')
};

// For the pages whose body is third-party content (federation data and
// webmentions): no script can execute on them at all.
export const THIRD_PARTY_CONTENT_HEADERS = {
  ...SHARED,
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};

const THIRD_PARTY_CONTENT_PATH = /^\/api\/(activitypub-html|mentions)/;

export const headersFor = (pathname) =>
  THIRD_PARTY_CONTENT_PATH.test(pathname) ? THIRD_PARTY_CONTENT_HEADERS : SITE_HEADERS;

export const ACTIVITY_JSON = 'application/activity+json';

// https://developers.cloudflare.com/workers/static-assets/headers/
export const renderHeadersFile = () => {
  const rule = (pattern, headers) =>
    `${pattern}\n${Object.entries(headers).map(([name, value]) => `  ${name}: ${value}\n`).join('')}`;
  return [rule('/*', SITE_HEADERS), rule('/*.ajson', { 'Content-Type': ACTIVITY_JSON })].join('\n');
};
