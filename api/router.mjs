// Vercel entry for every /api/* route (vercel.json rewrites /api/<route> to /api/router?__r=<route>).
// Same handler the Netlify function used, so the site behaves the same on both hosts.
// A stray background rejection (e.g. an RPC call that loses a race) must not kill the function.
process.on("unhandledRejection", (e) => console.error("unhandledRejection", e));
process.on("uncaughtException", (e) => console.error("uncaughtException", e));

let handlerPromise;
const loadHandler = () => (handlerPromise ??= import("../build/server.bundle.mjs").then((m) => m.handle));

async function run(req) {
  let handle;
  try {
    handle = await loadHandler();
  } catch (e) {
    handlerPromise = undefined;
    return new Response(JSON.stringify({ error: `Server failed to start: ${e.message}` }), {
      status: 500, headers: { "content-type": "application/json" },
    });
  }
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
