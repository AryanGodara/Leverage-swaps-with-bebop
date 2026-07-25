/**
 * Deploy the factory to the running fork. Same code path the UI's network switch uses, so
 * a headless run and a click cannot drift apart.
 */
import { ensureFactory } from "../src/fork";
import { clientFor } from "../src/chain";

await clientFor("fork").getChainId().catch(() => {
  console.error("\n  fork is not running — start it from the UI, or `make anvil` in another terminal\n");
  process.exit(1);
});

const factory = await ensureFactory();
console.log(`PositionFactory (fork)  ${factory}`);
