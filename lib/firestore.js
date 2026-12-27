// A small Firestore client over the REST API, for the handlers that keep
// ActivityPub followers and interactions there.
//
// firebase-admin talks to Firestore over gRPC, which the Workers runtime cannot
// open, so this implements the few calls the handlers make with the same names
// and shapes: collection().doc().get()/set()/delete(), subcollections,
// collection.get(), select().offset().limit().get() and count().get().
//
// Document ids are kept raw in the API here and percent-encoded only when they
// become a URL segment. The ids in use already contain percent signs
// (lib/activitypub/utils/docId.ts), so the encoding must happen exactly once.
import { createSign } from 'node:crypto';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';
const API = 'https://firestore.googleapis.com/v1';
const TIMEOUT_MS = 10 * 1000;
const PAGE_SIZE = 300;

export class FirestoreError extends Error {
  constructor(status, message) {
    super(`firestore: ${status} ${message}`);
    this.name = 'FirestoreError';
    this.status = status;
  }
}

export function encodeValue(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === 'object') return { mapValue: { fields: encodeFields(value) } };
  throw new TypeError(`firestore: cannot store a value of type ${typeof value}`);
}

const encodeFields = (data) =>
  Object.fromEntries(Object.entries(data).map(([key, value]) => [key, encodeValue(value)]));

export function decodeValue(value) {
  if ('nullValue' in value) return null;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue.fields);
  // Strings, booleans, timestamps, bytes and references are usable as sent.
  return Object.values(value)[0];
}

const decodeFields = (fields = {}) =>
  Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));

const base64url = (value) => Buffer.from(value).toString('base64url');

export function createFirestore({ projectId, clientEmail, privateKey, fetch: fetchImpl = (...args) => fetch(...args), now = Date.now }) {
  const root = `projects/${projectId}/databases/(default)/documents`;
  let token = null;

  async function accessToken() {
    if (token && token.expires > now()) return token.value;
    const issued = Math.floor(now() / 1000);
    const claims = { iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: issued, exp: issued + 3600 };
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify(claims))}`;
    const assertion = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url')}`;
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new FirestoreError(response.status, 'could not get an access token');
    }
    const { access_token: value, expires_in: lifetime } = await response.json();
    // Renewed a minute early so a token cannot expire on its way to the API.
    token = { value, expires: now() + (lifetime - 60) * 1000 };
    return value;
  }

  // One retry for an overloaded or restarting backend. Every call this client
  // makes is safe to repeat: reads, whole-document writes and deletes.
  async function call(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetchImpl(`${API}/${path}`, {
        method,
        headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      if (response.ok) return await response.json();
      await response.body?.cancel();
      if (response.status === 404 && method === 'GET') return null;
      if (attempt === 0 && (response.status === 429 || response.status >= 500)) continue;
      // The path is left out: a document id is a peer's URL.
      throw new FirestoreError(response.status, method);
    }
  }

  const snapshot = (ref, document) => {
    const data = document === null ? undefined : decodeFields(document.fields);
    return { ref, exists: document !== null, data: () => data, get: (field) => data?.[field] };
  };

  const docRef = (path) => ({
    collection: (id) => collectionRef(path, id),
    get: async () => snapshot(docRef(path), await call('GET', path)),
    set: async (data) => { await call('PATCH', path, { fields: encodeFields(data) }); },
    delete: async () => { await call('DELETE', path); }
  });

  const collectionRef = (parent, id) => {
    const path = `${parent}/${encodeURIComponent(id)}`;
    const doc = (docId) => docRef(`${path}/${encodeURIComponent(docId)}`);
    const documentSnapshot = (document) => snapshot(doc(document.name.slice(document.name.lastIndexOf('/') + 1)), document);

    const query = (structured) => ({
      select: (...fields) => query({ ...structured, select: { fields: fields.map((fieldPath) => ({ fieldPath })) } }),
      offset: (offset) => query({ ...structured, offset }),
      limit: (limit) => query({ ...structured, limit }),
      get: async () => {
        const results = await call('POST', `${parent}:runQuery`, { structuredQuery: structured });
        // A result without a document only reports progress.
        const docs = results.filter(({ document }) => document).map(({ document }) => documentSnapshot(document));
        return { docs, size: docs.length };
      }
    });
    const everything = { from: [{ collectionId: id }] };

    return {
      doc,
      select: (...fields) => query(everything).select(...fields),
      get: async () => {
        const docs = [];
        let pageToken = '';
        do {
          const params = new URLSearchParams({ pageSize: String(PAGE_SIZE), ...(pageToken && { pageToken }) });
          const page = await call('GET', `${path}?${params}`);
          docs.push(...(page?.documents ?? []).map(documentSnapshot));
          pageToken = page?.nextPageToken ?? '';
        } while (pageToken);
        return { docs, size: docs.length };
      },
      count: () => ({
        get: async () => {
          const results = await call('POST', `${parent}:runAggregationQuery`, {
            structuredAggregationQuery: { structuredQuery: everything, aggregations: [{ alias: 'count', count: {} }] }
          });
          const { count } = results.find(({ result }) => result).result.aggregateFields;
          return { data: () => ({ count: decodeValue(count) }) };
        }
      })
    };
  };

  return { collection: (id) => collectionRef(root, id) };
}

let shared;

// The client for the configured project. It is made on first use, so importing a
// handler does not need credentials, and it is shared so that requests reuse the
// access token.
export function firestore() {
  return {
    collection: (id) => {
      shared ??= createFirestore({
        projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n')
      });
      return shared.collection(id);
    }
  };
}
