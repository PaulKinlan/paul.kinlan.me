// The site's redirects. Returns { location, status } or null.
const CANONICAL_HOST = 'paul.kinlan.me';

// Hosts that only point at the site, with the status each has always used.
const ALIAS_HOSTS = {
  'kinlan.me': 308,
  'www.kinlan.me': 308,
  'kinlan.co.uk': 301,
  'www.kinlan.co.uk': 301
};

const PATHS = [
  [/^\/amp\/(.+)\/$/, '/$1/'],
  [/^\/\d+\/\d+\/(.+)\.html$/, '/$1/'],
  [/^\/atom\.xml$/, '/index.xml']
];

export function redirectFor(requestUrl) {
  const url = new URL(requestUrl);
  const aliasStatus = ALIAS_HOSTS[url.hostname];
  if (aliasStatus) {
    url.protocol = 'https:';
    url.host = CANONICAL_HOST;
    url.port = '';
    return { location: url.href, status: aliasStatus };
  }
  for (const [pattern, target] of PATHS) {
    if (!pattern.test(url.pathname)) continue;
    // Assigning the path keeps the host, so a captured "/evil.example" cannot
    // become a protocol-relative redirect.
    url.pathname = url.pathname.replace(pattern, target);
    return { location: url.href, status: 308 };
  }
  return null;
}
