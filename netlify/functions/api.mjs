// All API routes: /api/coin, /api/quote, /api/prices, /api/pool
import { coinInfo, quote, prices, fetchPool } from "../../lib/server.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\//, "").replace(/\/$/, "");
  try {
    if (route === "coin") return json(await coinInfo(url.searchParams.get("mint"), url.searchParams.get("owner")));
    if (route === "prices") return json(await prices((url.searchParams.get("mints") || "").split(",").filter(Boolean)));
    if (route === "pool") return json(await fetchPool());
    if (route === "quote" && req.method === "POST") return json(await quote(await req.json()));
    return json({ error: "Not found" }, 404);
  } catch (e) {
    return json({ error: e.message || String(e) }, 400);
  }
};

export const config = { path: "/api/*" };
