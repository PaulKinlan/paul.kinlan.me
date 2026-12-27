import type { ApiRequest, ApiResponse } from '../../lib/http.js';

export default function (req: ApiRequest, res: ApiResponse) {
  const { resource } = req.query;
  res.statusCode = 200;
  res.setHeader("Content-Type", `application/json; profile="http://nodeinfo.diaspora.software/ns/schema/2.1#"`);
  res.json({
    "links": [
      {
        "rel": "http://nodeinfo.diaspora.software/ns/schema/2.1",
        "href": "https://paul.kinlan.me/nodeinfo/2.1"
      }
    ]
  });
}
