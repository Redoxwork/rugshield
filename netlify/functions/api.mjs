// All API routes: /api/coin, /api/quote, /api/prices, /api/pool
// Imports a pre-bundled copy of lib/ (built by `npm run build:server`) so Netlify
// doesn't have to resolve Solana's CommonJS/ESM dependency mix at runtime.
import { handle } from "../../build/server.bundle.mjs";

export default handle;

export const config = { path: "/api/*" };
