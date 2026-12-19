// HTTP routes for /api/* (used by the Netlify function and the local dev server).
import { coinInfo, quote, prices, fetchPool, runKeeper, tape } from "./server.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function handle(req) {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\//, "").replace(/\/$/, "");
  try {
    if (route === "coin") return json(await coinInfo(url.searchParams.get("mint"), url.searchParams.get("owner")));
    if (route === "prices") return json(await prices((url.searchParams.get("mints") || "").split(",").filter(Boolean)));
    if (route === "pool") return json(await fetchPool());
    if (route === "tape") return json(await tape((url.searchParams.get("mints") || "").split(",").filter(Boolean)));
    if (route === "quote" && req.method === "POST") return json(await quote(await req.json()));
    return json({ error: "Not found" }, 404);
  } catch (e) {
    const cause = e?.cause ? ` (${e.cause.code || e.cause.message || e.cause})` : "";
    return json({ error: (e.message || String(e)) + cause }, 400);
  }
}

export { runKeeper };
