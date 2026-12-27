// The mentions endpoint with webmention.io replaced, for tests/workerd-mentions.test.mjs.
import { createMentionsHandler } from '../../api/mentions.js';
import { runHandler } from '../../lib/http.ts';

const children = [{
  'wm-property': 'in-reply-to',
  url: 'https://remote.example/reply',
  author: { name: 'Ada' },
  content: { text: 'Lovely post é' }
}];
const handler = createMentionsHandler(async () => Response.json({ children }));

export default { fetch: (request) => runHandler(handler, request) };
