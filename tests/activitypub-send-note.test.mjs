// The hourly delivery of the newest post to ActivityPub followers
// (lib/activitypub/sendNote.ts). Firestore, the actor lookup and the signed
// request are stubbed; nothing leaves the process.
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';

import { build } from 'esbuild';

const STUBS = {
  firestore: `
    export const firestore = () => ({ collection: (name) => name === 'config'
      ? { doc: () => ({
          get: async () => ({ exists: globalThis.__notes.config !== undefined, data: () => globalThis.__notes.config }),
          // Finishes late, so a caller that does not wait returns before the write.
          set: async (value) => { await new Promise((done) => setTimeout(done, 5)); globalThis.__notes.config = value; }
        }) }
      : { get: async () => ({ docs: globalThis.__notes.followers.map((actor) => ({
          data: () => ({ actor }),
          ref: { delete: async () => { globalThis.__notes.pruned.push(actor); } }
        })) }) } });`,
  fetchActorInformation: `
    export const fetchActorInformation = async (actor) => globalThis.__notes.actors[actor];`,
  sendSignedRequest: `
    import { BlockedRequestError } from './guardedFetch.js';
    export const sendSignedRequest = async (inbox, activity) => {
      globalThis.__notes.sent.push([String(inbox), activity.id]);
      const reason = globalThis.__notes.failures[String(inbox)];
      if (reason) throw new BlockedRequestError(reason, reason);
      return new Response('', { status: 202 });
    };`
};

const dir = mkdtempSync(join(tmpdir(), 'send-note-'));
const utils = new URL('../lib/activitypub/utils/', import.meta.url).pathname;
const built = await build({
  entryPoints: [new URL('../lib/activitypub/sendNote.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  plugins: [{ name: 'send-note-stubs', setup(plugin) {
    plugin.onResolve({ filter: /\/(firestore|fetchActorInformation|sendSignedRequest)\.js$/ },
      ({ path }) => ({ path: /(\w+)\.js$/.exec(path)[1], namespace: 'stub' }));
    plugin.onLoad({ filter: /.*/, namespace: 'stub' },
      ({ path }) => ({ loader: 'js', contents: STUBS[path], resolveDir: utils }));
  } }]
});
writeFileSync(join(dir, 'sendNote.mjs'), built.outputFiles[0].contents);
const { sendLatestNote } = await import(`file://${join(dir, 'sendNote.mjs')}`);
after(() => rmSync(dir, { recursive: true, force: true }));

const ALEX = 'https://a.example/users/alex';
const SAM = 'https://b.example/users/sam';
const note = (n) => ({ id: `https://paul.kinlan.me/post-${n}`, type: 'Create', object: { type: 'Note' } });

beforeEach(() => {
  globalThis.__notes = {
    config: { lastId: note(1).id },
    followers: [ALEX, SAM],
    actors: { [ALEX]: { inbox: `${ALEX}/inbox` }, [SAM]: { inbox: `${SAM}/inbox` } },
    failures: {}, sent: [], pruned: []
  };
});

test('sends only the newest note, to every follower, and has recorded it on return', async () => {
  await sendLatestNote({ orderedItems: [note(2), note(1)] });
  assert.deepEqual(globalThis.__notes.sent, [[`${ALEX}/inbox`, note(2).id], [`${SAM}/inbox`, note(2).id]]);
  // Work left running when a Worker's handler returns can be cancelled, and a lost
  // write here would deliver the same post again an hour later.
  assert.deepEqual(globalThis.__notes.config, { lastId: note(2).id });
});

test('a note that was already sent is not sent again', async () => {
  await sendLatestNote({ orderedItems: [note(2), note(1)] });
  globalThis.__notes.sent = [];
  await sendLatestNote({ orderedItems: [note(2), note(1)] });
  assert.deepEqual(globalThis.__notes.sent, []);
  assert.deepEqual(globalThis.__notes.config, { lastId: note(2).id });
});

test('the first run creates its config record', async () => {
  globalThis.__notes.config = undefined;
  await sendLatestNote({ orderedItems: [note(1)] });
  assert.deepEqual(globalThis.__notes.config, { lastId: note(1).id });
});

test('a follower with an unsafe inbox is removed and never sent to', async () => {
  globalThis.__notes.actors[ALEX] = { inbox: 'http://127.0.0.1/inbox' };
  await sendLatestNote({ orderedItems: [note(2)] });
  assert.deepEqual(globalThis.__notes.pruned, [ALEX]);
  assert.deepEqual(globalThis.__notes.sent, [[`${SAM}/inbox`, note(2).id]]);
});

test('an inbox that resolves to a private address is removed; one that fails to resolve is kept', async () => {
  globalThis.__notes.failures = { [`${ALEX}/inbox`]: 'private-address', [`${SAM}/inbox`]: 'dns' };
  await sendLatestNote({ orderedItems: [note(2)] });
  assert.deepEqual(globalThis.__notes.pruned, [ALEX]);
});

test('delivery has no HTTP route', () => {
  // It is a mail-out to every follower, so nothing but the cron may start it.
  const worker = readFileSync(new URL('../worker/index.ts', import.meta.url), 'utf8');
  const uses = worker.split('\n').filter((line) => line.includes('sendLatestNote'));
  assert.deepEqual(uses.map((line) => line.trim()), [
    "import { sendLatestNote } from '../lib/activitypub/sendNote.js';",
    'await sendLatestNote(await response.json());'
  ]);
});
