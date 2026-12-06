// Local stand-in for the Netlify function: node scripts/dev-api.mjs (port 8787)
import http from "node:http";
import { handle as handler } from "../lib/api-handler.mjs";
http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const r = await handler(new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, body: req.method === "POST" ? body : undefined }));
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(await r.text());
}).listen(8787, () => console.log("api on :8787"));
