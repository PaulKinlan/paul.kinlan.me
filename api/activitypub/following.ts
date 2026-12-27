import type { ApiRequest, ApiResponse } from '../../lib/http.js';

export default function (req: ApiRequest, res: ApiResponse) {
  res.statusCode = 200;
  res.setHeader("Content-Type", `application/activity+json`);
  res.end('ok');
};
