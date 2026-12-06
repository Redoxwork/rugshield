// Run the keeper locally. `node scripts/keeper.mjs` = one pass; `--loop 30` = every 30s.
import { runKeeper } from "../lib/server.mjs";

const i = process.argv.indexOf("--loop");
const every = i > -1 ? Number(process.argv[i + 1] || 60) : 0;
do {
  const r = await runKeeper();
  console.log(`[${r.at}] checked ${r.checked} covers, ${r.actions.length} actions`);
  if (every) await new Promise((res) => setTimeout(res, every * 1000));
} while (every);
