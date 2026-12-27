// Writes public/_headers, the static-file half of lib/site-headers.js. Runs after
// Hugo as the last step of `npm run build`.
import { writeFileSync } from 'node:fs';

import { renderHeadersFile } from '../lib/site-headers.js';

writeFileSync(new URL('../public/_headers', import.meta.url), renderHeadersFile());
