// Scheduled keeper: every 15 minutes, check every live cover against CoinGecko.
import { runKeeper } from "../../build/server.bundle.mjs";

export default async () => {
  const result = await runKeeper();
  console.log(JSON.stringify(result));
};

export const config = { schedule: "*/15 * * * *" };
