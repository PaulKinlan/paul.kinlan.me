import type { ApiRequest, ApiResponse } from '../../lib/http.js';

export default function (req: ApiRequest, res: ApiResponse) {
  const { resource } = req.query;
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.json({
  "provider_urls":
     ["https://sso.kinlan.me/test/fedcm.json"]
});
}
