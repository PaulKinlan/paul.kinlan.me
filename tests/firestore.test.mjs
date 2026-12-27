// The Firestore REST client (lib/firestore.js) against a scripted fetch.
import { strict as assert } from 'node:assert';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';

import { createFirestore, decodeValue, encodeValue } from '../lib/firestore.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const ROOT = 'https://firestore.googleapis.com/v1/projects/demo/databases/(default)/documents';

const setup = (...answers) => {
  const calls = [];
  const tokens = [];
  const clock = { now: Date.UTC(2026, 0, 1) };
  const db = createFirestore({
    projectId: 'demo', clientEmail: 'site@demo.example', privateKey, now: () => clock.now,
    fetch: async (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        tokens.push(new URLSearchParams(init.body).get('assertion'));
        return Response.json({ access_token: `token-${tokens.length}`, expires_in: 3600 });
      }
      calls.push({ method: init.method, url, auth: init.headers.authorization, body: init.body && JSON.parse(init.body) });
      const answer = answers.shift() ?? {};
      return typeof answer === 'number' ? new Response('', { status: answer }) : Response.json(answer);
    }
  });
  return { db, calls, tokens, clock };
};

test('values survive the trip to Firestore and back', () => {
  const value = { s: 'x', t: true, i: 3, d: 1.5, n: null, list: ['a', { b: [] }], map: { deep: { x: 1 } } };
  assert.deepEqual(decodeValue(encodeValue(value)), value);
  assert.throws(() => encodeValue(undefined), TypeError);
});

test('signs in with a signed assertion and reuses the token until it is about to expire', async () => {
  const { db, calls, tokens, clock } = setup();
  await db.collection('config').doc('config').get();
  await db.collection('config').doc('config').get();
  assert.equal(tokens.length, 1);
  assert.equal(calls[1].auth, 'Bearer token-1');

  const [header, claims, signature] = tokens[0].split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, signature, 'base64url'));
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, 'site@demo.example');

  clock.now += 3541 * 1000;
  await db.collection('config').doc('config').get();
  assert.equal(calls[2].auth, 'Bearer token-2');
});

test('a document id is encoded exactly once, so stored ids with percent signs still match', async () => {
  const { db, calls } = setup();
  await db.collection('likes').doc('https%3A%2F%2Fa.example').collection('messages').doc('a/b').set({ x: 1 });
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, `${ROOT}/likes/https%253A%252F%252Fa.example/messages/a%2Fb`);
  assert.deepEqual(calls[0].body, { fields: { x: { integerValue: '1' } } });
});

test('a missing document does not exist, and its data is undefined', async () => {
  const { db } = setup(404);
  const doc = await db.collection('config').doc('config').get();
  assert.equal(doc.exists, false);
  assert.equal(doc.data(), undefined);
});

test('a collection is read to its last page, and its refs point at the documents', async () => {
  const document = (id) => ({ name: `projects/demo/databases/(default)/documents/followers/${id}`, fields: { actor: { stringValue: id } } });
  const { db, calls } = setup({ documents: [document('a%2Fb')], nextPageToken: 'more' }, { documents: [document('c')] }, {});
  const { docs, size } = await db.collection('followers').get();
  assert.equal(size, 2);
  assert.deepEqual(docs.map((doc) => doc.data().actor), ['a%2Fb', 'c']);
  assert.match(calls[1].url, /pageToken=more/);
  await docs[0].ref.delete();
  assert.equal(calls[2].method, 'DELETE');
  assert.equal(calls[2].url, `${ROOT}/followers/a%252Fb`);
});

test('a bounded query and a count send what they were asked', async () => {
  const { db, calls } = setup(
    [{ readTime: 'x' }, { document: { name: 'x/followers/a', fields: { actor: { stringValue: 'a' } } } }],
    [{ result: { aggregateFields: { count: { integerValue: '42' } } } }]
  );
  const page = await db.collection('followers').select('actor').offset(20).limit(10).get();
  assert.equal(page.size, 1, 'a progress-only result is not a document');
  assert.equal(page.docs[0].get('actor'), 'a');
  assert.deepEqual(calls[0].body.structuredQuery, {
    from: [{ collectionId: 'followers' }], select: { fields: [{ fieldPath: 'actor' }] }, offset: 20, limit: 10
  });
  assert.equal((await db.collection('followers').count().get()).data().count, 42);
});

test('an overloaded backend is retried once; other errors are not, and never name the document', async () => {
  const recovered = setup(503, { fields: {} });
  assert.equal((await recovered.db.collection('c').doc('d').get()).exists, true);

  const down = setup(503, 503);
  await assert.rejects(down.db.collection('c').doc('d').get(), { name: 'FirestoreError', status: 503 });

  const denied = setup(403);
  await assert.rejects(denied.db.collection('c').doc('private-peer').get(),
    (error) => error.status === 403 && !error.message.includes('private-peer'));
  assert.equal(denied.calls.length, 1);
});
