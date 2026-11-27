/*
 * Reading the event history: from each chain's logs, in chunks, never losing what was already read.
 * Used by the web app (to read only what is newer than the saved snapshot) and by
 * web/scripts/snapshot-history.ts (to build that snapshot).
 */
import { createPublicClient, http, type Hex, type PublicClient } from "viem";
import { hubAbi, vaultAbi } from "./abi";
import { HUB, HUB_DEPLOY_BLOCK, LANES } from "./config";

export type EvKind =
  | "spent" | "released" | "granted" | "reset"
  | "closed" | "epochClosing" | "reissued" | "spenderSet" | "requested" | "hubReleased" | "granting" | "done" | "expired" | "epochStarted";

export interface Ev {
  id: string;
  chain: string; // lane key or "lasna"
  kind: EvKind;
  block: bigint;
  tx: Hex;
  logIndex: number;
  ts: number;
  args: Record<string, any>;
}

export const CHAINS: string[] = [...LANES.map((l) => l.key), "lasna"];

/**
 * Where logs are read from. Public endpoints allow very different block ranges per request, so each
 * has its own span. They are tried in order; the next one is used when one fails or rate-limits.
 */
const SOURCES: Record<string, { url: string; span: bigint }[]> = {
  base: [
    { url: "https://base-sepolia.gateway.tenderly.co", span: 2_000_000n },
    { url: "https://base-sepolia-rpc.publicnode.com", span: 50_000n },
    { url: "https://sepolia.base.org", span: 200n },
  ],
  unichain: [
    { url: "https://unichain-sepolia-rpc.publicnode.com", span: 50_000n },
    { url: "https://sepolia.unichain.org", span: 1_000n },
  ],
  lasna: [{ url: "https://lasna-rpc.rnk.dev/", span: 25_000n }],
};

/** Blocks held back from the newest one, so a lagging RPC node can't silently skip fresh logs. */
const MARGIN: Record<string, bigint> = { base: 15n, unichain: 3n, lasna: 3n };
const PARALLEL = 3;

const VAULT_KINDS: Record<string, EvKind> = { Spent: "spent", Released: "released", Granted: "granted", EpochReset: "reset", EpochClosed: "closed", SpenderSet: "spenderSet" };
const HUB_KINDS: Record<string, EvKind> = {
  TransferRequested: "requested", TransferReleased: "hubReleased", TransferGranting: "granting",
  TransferDone: "done", TransferExpired: "expired", EpochStarted: "epochStarted",
  EpochClosing: "epochClosing", ResetReissued: "reissued",
};

const clients = new Map<string, PublicClient>();
function client(url: string): PublicClient {
  let c = clients.get(url);
  if (!c) {
    c = createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 0, batch: url.includes("lasna") ? { batchSize: 30, wait: 20 } : false }) }) as PublicClient;
    clients.set(url, c);
  }
  return c;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function anySource<T>(chain: string, fn: (c: PublicClient) => Promise<T>): Promise<T> {
  let last: unknown;
  for (let round = 0; round < 2; round++) {
    for (const s of SOURCES[chain]) {
      try { return await fn(client(s.url)); } catch (e) { last = e; }
    }
    await sleep(800);
  }
  throw last;
}

export function deployBlock(chain: string): bigint {
  return BigInt(chain === "lasna" ? HUB_DEPLOY_BLOCK : LANES.find((l) => l.key === chain)!.deployBlock);
}

/** The newest block that is safe to read up to, and its timestamp. */
export async function safeHead(chain: string): Promise<{ block: bigint; ts: number }> {
  return anySource(chain, async (c) => {
    const n = (await c.getBlockNumber({ cacheTime: 0 })) - MARGIN[chain];
    const b = await c.getBlock({ blockNumber: n });
    return { block: n, ts: Number(b.timestamp) };
  });
}

const blockTs = new Map<string, number>();

async function readRange(chain: string, url: string, from: bigint, to: bigint): Promise<Ev[]> {
  const c = client(url);
  const lane = LANES.find((l) => l.key === chain);
  const logs: any[] = await c.getContractEvents({ address: lane ? lane.vault : HUB, abi: (lane ? vaultAbi : hubAbi) as any, fromBlock: from, toBlock: to });
  const kinds = lane ? VAULT_KINDS : HUB_KINDS;
  const out: Ev[] = [];
  for (const l of logs) {
    const kind = kinds[l.eventName as string];
    if (!kind) continue;
    out.push({
      id: `${chain}:${l.transactionHash}:${l.logIndex}`, chain, kind, block: l.blockNumber, tx: l.transactionHash, logIndex: l.logIndex,
      ts: lane && l.args.timestamp !== undefined ? Number(l.args.timestamp) : 0, args: l.args,
    });
  }
  if (!lane) {
    // Hub events carry no timestamp: read their blocks. A range only counts as read once this works too.
    await Promise.all(out.map(async (e) => {
      const k = e.block.toString();
      let t = blockTs.get(k);
      if (t === undefined) {
        t = Number((await c.getBlock({ blockNumber: e.block })).timestamp);
        blockTs.set(k, t);
      }
      e.ts = t;
    }));
  }
  return out;
}

/**
 * Reads [from, to] and hands each finished chunk to `onChunk` with the next block still unread.
 * If it fails part-way it throws, and everything already handed over stays valid: call again from
 * the last `next`.
 */
export async function readChain(chain: string, from: bigint, to: bigint, onChunk: (events: Ev[], next: bigint) => void): Promise<void> {
  let cur = from;
  let last: unknown;
  while (cur <= to) {
    let moved = false;
    for (let round = 0; round < 3 && !moved; round++) {
      if (round) await sleep(1200 * round);
      for (const s of SOURCES[chain]) {
        const ranges: [bigint, bigint][] = [];
        for (let a = cur; a <= to && ranges.length < PARALLEL; a += s.span) ranges.push([a, a + s.span - 1n < to ? a + s.span - 1n : to]);
        const results = await Promise.allSettled(ranges.map(([a, b]) => readRange(chain, s.url, a, b)));
        // keep the unbroken run of successes from the front
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          if (r.status !== "fulfilled") { last = r.reason; break; }
          cur = ranges[i][1] + 1n;
          onChunk(r.value, cur);
          moved = true;
        }
        if (moved) break;
      }
    }
    if (!moved) throw last;
  }
}

// ------------------------------------------------------------------ saved snapshot format

export interface SavedHistory {
  generatedAt: string;
  hub: string;
  vaults: Record<string, string>;
  /** Per chain: every block up to `block` (time `ts`) is included. */
  through: Record<string, { block: string; ts: number }>;
  /** Highest total ever seen per period, computed when the snapshot was made. */
  periods: { epoch: number; budget: string; peak: string; events: number; withinBudget: boolean }[];
  events: any[];
}

export const encodeEvents = (events: Ev[]): any[] =>
  JSON.parse(JSON.stringify(events, (_k, v) => (typeof v === "bigint" ? { $n: v.toString() } : v)));

export const decodeEvents = (raw: any[]): Ev[] =>
  JSON.parse(JSON.stringify(raw), (_k, v) => (v && typeof v === "object" && typeof v.$n === "string" ? BigInt(v.$n) : v));

/** A snapshot only counts if it was made for the contracts this build points at. */
export function matchesDeployment(s: SavedHistory): boolean {
  return s.hub?.toLowerCase() === HUB.toLowerCase() && LANES.every((l) => s.vaults?.[l.key]?.toLowerCase() === l.vault.toLowerCase());
}

/**
 * The events it is fair to add up across chains: only those up to the moment every vault chain has been
 * read to, and no grant without its release. Otherwise a half-read history could look over budget.
 */
export function consistentEvents(events: Ev[], upTo: number): Ev[] {
  const released = new Map<string, number>();
  for (const e of events) if (e.kind === "released" && e.ts <= upTo) released.set(e.args.transferId, e.ts);
  return events.filter((e) => e.ts <= upTo && (e.kind !== "granted" || released.has(e.args.transferId)));
}
