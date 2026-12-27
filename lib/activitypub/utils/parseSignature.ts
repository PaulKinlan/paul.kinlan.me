import type { ApiRequest } from '../../../lib/http.js';
import parser from '../../http-signature/index.js';

export function parseSignature(request: ApiRequest) {
  const { url, method, headers } = request;
  return parser.parse({ url, method, headers });
}
