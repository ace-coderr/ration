/**
 * Saves the whole event history since deployment into web/src/data/history.json, which ships with the
 * site. The app then only reads blocks newer than this. Run it again (and redeploy) to refresh it.
 *
 *   pnpm snapshot
 *
 * Read-only. Writes nothing unless every chain was read completely and checks out.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseAbi } from "viem";
import { LANES, HUB } from "../src/lib/config";
import { CHAINS, consistentEvents, decodeEvents, deployBlock, encodeEvents, matchesDeployment, readChain, safeHead, type Ev, type SavedHistory } from "../src/lib/history";
import { replay } from "../src/lib/verify";

const OUT = fileURLToPath(new URL("../src/data/history.json", import.meta.url));
const events = new Map<string, Ev>();
const through: SavedHistory["through"] = {};

// start from the previous snapshot when there is one, so a refresh only reads what is new
let previous: SavedHistory | undefined;
try { const s = JSON.parse(readFileSync(OUT, "utf8")) as SavedHistory; if (matchesDeployment(s)) previous = s; } catch { /* first run */ }
if (previous) for (const e of decodeEvents(previous.events)) events.set(e.id, e);

await Promise.all(CHAINS.map(async (chain) => {
  const head = await safeHead(chain);
  const from = previous?.through[chain] ? BigInt(previous.through[chain].block) + 1n : deployBlock(chain);
  let next = from;
  for (let attempt = 1; next <= head.block; attempt++) {
    try {
      await readChain(chain, next, head.block, (found, n) => { for (const e of found) events.set(e.id, e); next = n; });
    } catch (e) {
      if (attempt >= 20) throw new Error(`${chain}: gave up at block ${next}: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  through[chain] = { block: head.block.toString(), ts: head.ts };
  console.log(`${chain}: read blocks ${from} to ${head.block}`);
}));

const all = [...events.values()].sort((a, b) => a.ts - b.ts || (a.chain === b.chain ? Number(a.block - b.block) || a.logIndex - b.logIndex : a.chain.localeCompare(b.chain)));

// completeness: each vault numbers its events 1, 2, 3, …, so a missed log would leave a gap
for (const l of LANES) {
  const seqs = all.filter((e) => e.chain === l.key && e.args.seq !== undefined).map((e) => Number(e.args.seq)).sort((a, b) => a - b);
  const c = createPublicClient({ transport: http(l.rpc[0]) });
  const onChain = Number(await c.readContract({ address: l.vault, abi: parseAbi(["function seq() view returns (uint256)"]), functionName: "seq" }));
  const gap = seqs.findIndex((v, i) => v !== i + 1);
  if (gap !== -1) throw new Error(`${l.key}: event numbers have a gap before ${seqs[gap]}; snapshot not written`);
  if (seqs.length > onChain) throw new Error(`${l.key}: more events than the vault has numbered; snapshot not written`);
  console.log(`${l.key}: ${seqs.length} numbered events with no gap (vault is at ${onChain} now)`);
}

const upTo = Math.min(...LANES.map((l) => through[l.key].ts));
const result = replay(consistentEvents(all, upTo));
if (!result.ok) throw new Error(`replay found a violation, snapshot not written: ${result.violation}`);

const snapshot: SavedHistory = {
  generatedAt: new Date().toISOString(),
  hub: HUB,
  vaults: Object.fromEntries(LANES.map((l) => [l.key, l.vault])),
  through,
  periods: result.epochs.map((e) => ({ epoch: e.epoch, budget: e.budget.toString(), peak: e.peak.toString(), events: e.steps, withinBudget: e.peak <= e.budget })),
  events: encodeEvents(all),
};
mkdirSync(fileURLToPath(new URL("../src/data/", import.meta.url)), { recursive: true });
writeFileSync(OUT, JSON.stringify(snapshot) + "\n");

const count = (k: string) => all.filter((e) => e.kind === k).length;
console.log(`saved ${all.length} events: ${count("spent")} spends, ${count("done")} transfers done, periods ${snapshot.periods.map((p) => p.epoch).join(", ")}`);
console.table(snapshot.periods);
