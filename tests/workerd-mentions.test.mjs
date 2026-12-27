// /api/mentions inside workerd, the runtime it is deployed on. Node accepts a
// Readable without _read(), workerd does not: the page hung there while every
// Node test passed.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createTestHarness } from 'wrangler';

test('the mentions page is sent whole in workerd', { timeout: 60_000 }, async () => {
  const server = createTestHarness({
    workers: [{
      config: {
        name: 'mentions-test',
        main: fileURLToPath(new URL('./helpers/mentions.worker.js', import.meta.url)),
        compatibility_date: '2026-12-17'
      }
    }]
  });
  try {
    await server.listen();
    const response = await server.fetch('/api/mentions?url=https://paul.kinlan.me/', { signal: AbortSignal.timeout(10_000) });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.match(body, /Lovely post é/);
    assert.match(body, /<\/html>$/);
  } finally {
    await server.close();
  }
});
