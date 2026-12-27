// The request/response pair the handlers in api/ are written against, built on
// the Workers Request and Response.
//
// The shape is the Node one: a readable request with parsed `query`, and a
// writable response with status(), json() and setHeader(). Keeping it means a
// handler is a plain function that a test can call with a small fake.
import { Readable, Writable } from 'node:stream';

export type Query = Record<string, string | string[]>;

export interface ApiRequest extends Readable {
  method: string;
  /** Path and query exactly as requested: HTTP signatures cover this value. */
  url: string;
  headers: Record<string, string>;
  query: Query;
}

export class ApiResponse extends Writable {
  statusCode = 200;
  readonly #headers = new Headers();
  readonly #chunks: Uint8Array[] = [];
  #piped = false;

  constructor() {
    super();
    this.once('pipe', () => { this.#piped = true; });
  }

  _write(chunk: Uint8Array, _encoding: string, done: () => void) {
    this.#chunks.push(chunk);
    done();
  }

  setHeader(name: string, value: string) {
    this.#headers.set(name, value);
    return this;
  }

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  json(value: unknown) {
    if (!this.#headers.has('content-type')) this.setHeader('content-type', 'application/json; charset=utf-8');
    return this.end(JSON.stringify(value));
  }

  /** Whether a stream is still being piped in after the handler has returned. */
  get piped() {
    return this.#piped;
  }

  toResponse() {
    const nullBody = [204, 205, 304].includes(this.statusCode);
    return new Response(nullBody ? null : Buffer.concat(this.#chunks), {
      status: this.statusCode,
      headers: this.#headers
    });
  }
}

export type ApiHandler = (req: ApiRequest, res: ApiResponse) => unknown;

function parseQuery(params: URLSearchParams): Query {
  const query: Query = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    query[key] = values.length === 1 ? values[0] : values;
  }
  return query;
}

export async function runHandler(handler: ApiHandler, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const headers = Object.fromEntries(request.headers);
  // Nothing in front of the Worker sets this, so it is only ever caller input, and
  // api/activitypub/inbox.ts would prefer it to the Host header.
  delete headers['x-forwarded-host'];

  const req = Object.assign(Readable.from((request.body ?? []) as unknown as AsyncIterable<Uint8Array>), {
    method: request.method,
    url: `${url.pathname}${url.search}`,
    headers,
    query: parseQuery(url.searchParams)
  }) as ApiRequest;
  const res = new ApiResponse();

  const finished = new Promise<void>((resolve, reject) => {
    res.once('finish', resolve);
    res.once('error', reject);
  });
  // A handler that throws leaves `finished` pending; the rejection below wins.
  await handler(req, res);
  // Some handlers return without a body once they decide to ignore a request.
  if (!res.piped && !res.writableEnded) res.end();
  await finished;
  return res.toResponse();
}
