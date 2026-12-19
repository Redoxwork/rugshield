// Vercel entry for every /api/* route (vercel.json rewrites /api/<route> to /api/router?__r=<route>).
// Same handler the Netlify function used, so the site behaves the same on both hosts.
import { handle } from "../lib/api-handler.mjs";

async function run(req) {
  const url = new URL(req.url);
  const route = url.searchParams.get("__r");
  if (route !== null) {
    url.pathname = `/api/${route}`;
    url.searchParams.delete("__r");
  }
  const init = { method: req.method, headers: req.headers };
  if (req.method !== "GET" && req.method !== "HEAD") init.body = await req.text();
  return handle(new Request(url, init));
}

export const GET = run;
export const POST = run;
