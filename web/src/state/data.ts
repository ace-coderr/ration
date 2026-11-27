import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { Address, Hex } from "viem";
import savedHistory from "@/data/history.json";
import { CHAINS, decodeEvents, deployBlock, matchesDeployment, readChain, safeHead, type Ev, type EvKind, type SavedHistory } from "@/lib/history";
import { clientFor } from "@/lib/chains";
import { hubAbi, payableAbi, vaultAbi, erc20Abi } from "@/lib/abi";
import { HUB, LANES, SYSTEM, laneByChain, laneByKey, type LaneCfg } from "@/lib/config";

// ---------------------------------------------------------------- snapshot

export interface LaneSnap {
  cfg: LaneCfg;
  ok: boolean;
  slice: bigint;
  spent: bigint;
  epochId: bigint;
  epochStart: bigint;
  epochEnd: bigint;
  epochBudget: bigint;
  paused: boolean;
  restrict: boolean;
  owner: Address;
  tokenBalance: bigint;
  tokenAllowed: boolean;
  reserve: bigint;
  debt: bigint;
  native: bigint;
  chainTime: number;
}

export interface HubLane {
  chainId: number;
  vault: Address;
  weightBps: number;
  lowBps: number;
  active: boolean;
  slice: bigint;
  pendingOut: bigint;
  inbound: Hex;
  closed: boolean;
  resetConfirmed: boolean;
}

export interface HubSnap {
  ok: boolean;
  owner: Address;
  cronInterval: bigint;
  budget: bigint;
  epochLength: bigint;
  refillBps: number;
  timeout: bigint;
  minTransfer: bigint;
  callbackGas: bigint;
  epochId: bigint;
  epochStart: bigint;
  epochEnd: bigint;
  epochBudget: bigint;
  closing: boolean;
  startDelay: bigint;
  lanes: HubLane[];
  reserve: bigint;
  debt: bigint;
  native: bigint;
  chainTime: number;
}

export interface Snapshot {
  hub: HubSnap;
  lanes: LaneSnap[];
  fetchedAt: number;
}

async function fetchLane(cfg: LaneCfg): Promise<LaneSnap> {
  const c = clientFor(cfg.key);
  const v = { address: cfg.vault, abi: vaultAbi } as const;
  const [slice, spent, epochId, epochStart, epochEnd, epochBudget, paused, restrict, owner, tokenBalance, tokenAllowed, reserve, debt, native, block] =
    await Promise.all([
      c.readContract({ ...v, functionName: "slice" }),
      c.readContract({ ...v, functionName: "spentInEpoch" }),
      c.readContract({ ...v, functionName: "epochId" }),
      c.readContract({ ...v, functionName: "epochStart" }),
      c.readContract({ ...v, functionName: "epochEnd" }),
      c.readContract({ ...v, functionName: "epochBudget" }),
      c.readContract({ ...v, functionName: "paused" }),
      c.readContract({ ...v, functionName: "restrictRecipients" }),
      c.readContract({ ...v, functionName: "owner" }),
      c.readContract({ address: cfg.token, abi: erc20Abi, functionName: "balanceOf", args: [cfg.vault] }),
      c.readContract({ ...v, functionName: "tokenAllowed", args: [cfg.token] }),
      c.readContract({ address: cfg.callbackProxy, abi: payableAbi, functionName: "reserves", args: [cfg.vault] }),
      c.readContract({ address: cfg.callbackProxy, abi: payableAbi, functionName: "debts", args: [cfg.vault] }),
      c.getBalance({ address: cfg.vault }),
      c.getBlock({ blockTag: "latest" }),
    ]);
  return {
    cfg, ok: true, slice, spent, epochId, epochStart, epochEnd, epochBudget, paused, restrict, owner, tokenBalance, tokenAllowed,
    reserve, debt, native, chainTime: Number(block.timestamp),
  };
}

async function fetchHub(): Promise<HubSnap> {
  const c = clientFor("lasna");
  const h = { address: HUB, abi: hubAbi } as const;
  const [owner, cronInterval, budget, epochLength, refillBps, timeout, minTransfer, callbackGas, epochId, epochStart, epochEnd, epochBudget, laneCount, closing, startDelay, reserve, debt, native, block] =
    await Promise.all([
      c.readContract({ ...h, functionName: "OWNER" }),
      c.readContract({ ...h, functionName: "CRON_INTERVAL" }),
      c.readContract({ ...h, functionName: "budget" }),
      c.readContract({ ...h, functionName: "epochLength" }),
      c.readContract({ ...h, functionName: "refillBps" }),
      c.readContract({ ...h, functionName: "timeout" }),
      c.readContract({ ...h, functionName: "minTransfer" }),
      c.readContract({ ...h, functionName: "callbackGas" }),
      c.readContract({ ...h, functionName: "epochId" }),
      c.readContract({ ...h, functionName: "epochStart" }),
      c.readContract({ ...h, functionName: "epochEnd" }),
      c.readContract({ ...h, functionName: "epochBudget" }),
      c.readContract({ ...h, functionName: "laneCount" }),
      c.readContract({ ...h, functionName: "closing" }),
      c.readContract({ ...h, functionName: "startDelay" }),
      c.readContract({ address: SYSTEM, abi: payableAbi, functionName: "reserves", args: [HUB] }),
      c.readContract({ address: SYSTEM, abi: payableAbi, functionName: "debts", args: [HUB] }),
      c.getBalance({ address: HUB }),
      c.getBlock({ blockTag: "latest" }),
    ]);
  const lanes: HubLane[] = [];
  for (let i = 0n; i < laneCount; i++) {
    const l = await c.readContract({ ...h, functionName: "laneAt", args: [i] });
    lanes.push({
      chainId: Number(l.chainId), vault: l.vault, weightBps: l.weightBps, lowBps: l.lowBps, active: l.active,
      slice: l.slice, pendingOut: l.pendingOut, inbound: l.inbound, closed: l.closed, resetConfirmed: l.resetConfirmed,
    });
  }
  return {
    ok: true, owner, cronInterval, budget, epochLength, refillBps, timeout, minTransfer, callbackGas, epochId, epochStart,
    epochEnd, epochBudget, closing, startDelay, lanes, reserve, debt, native, chainTime: Number(block.timestamp),
  };
}

export async function fetchSnapshot(): Promise<Snapshot> {
  const [hub, ...lanes] = await Promise.all([fetchHub(), ...LANES.map(fetchLane)]);
  return { hub, lanes: lanes as LaneSnap[], fetchedAt: Date.now() };
}

export function useSnapshot() {
  return useQuery({
    queryKey: ["snapshot"],
    queryFn: fetchSnapshot,
    refetchInterval: 4000,
    staleTime: 2000,
    retry: 2,
    placeholderData: (prev) => prev,
  });
}

/** True when the last good read is old, or the latest refresh failed. */
export function useStale(): boolean {
  const q = useSnapshot();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 3000);
    return () => clearInterval(t);
  }, []);
  if (!q.data) return false;
  return q.isError || now - q.data.fetchedAt > 25_000;
}

// ---------------------------------------------------------------- events

export type { Ev, EvKind };

interface ChainState {
  next: bigint; // first block not read yet
  ts: number; // everything up to this time has been read
  failed: boolean; // the latest live read didn't finish
  job?: Promise<void>;
}

const saved = savedHistory as unknown as SavedHistory;
const usable = matchesDeployment(saved);

// The store starts from the history saved with the site, so pages have it before any RPC call.
const store = {
  events: new Map<string, Ev>(usable ? decodeEvents(saved.events).map((e) => [e.id, e]) : []),
  chains: new Map<string, ChainState>(
    CHAINS.map((k) => {
      const t = usable ? saved.through[k] : undefined;
      return [k, { next: t ? BigInt(t.block) + 1n : deployBlock(k), ts: t?.ts ?? 0, failed: false }];
    }),
  ),
  listeners: new Set<(fresh: Ev[]) => void>(),
};

/** Reads one chain forward from where it got to. Only one read per chain runs at a time. */
function refreshChain(chain: string): Promise<void> {
  const st = store.chains.get(chain)!;
  st.job ??= (async () => {
    try {
      const head = await safeHead(chain);
      if (head.block >= st.next) {
        await readChain(chain, st.next, head.block, (found, next) => {
          const added = found.filter((e) => !store.events.has(e.id));
          for (const e of added) store.events.set(e.id, e);
          st.next = next; // progress is kept even if a later chunk fails
          if (added.length) store.listeners.forEach((fn) => fn(added));
        });
      }
      st.ts = Math.max(st.ts, head.ts);
      st.failed = false;
    } catch {
      st.failed = true; // keep what was read; the next poll continues from st.next
    } finally {
      st.job = undefined;
    }
  })();
  return st.job;
}

export async function refreshEvents(): Promise<void> {
  await Promise.all(CHAINS.map(refreshChain));
}

export function onNewEvents(fn: (fresh: Ev[]) => void): () => void {
  store.listeners.add(fn);
  return () => store.listeners.delete(fn);
}

export const sortEvents = (a: Ev, b: Ev) => (a.ts !== b.ts ? a.ts - b.ts : a.block !== b.block ? (a.block < b.block ? -1 : 1) : a.logIndex - b.logIndex);

export interface HistoryStatus {
  upTo: number; // every vault chain has been read at least up to this time
  current: boolean; // that is recent enough to call the history live
  failed: string[]; // chains whose latest live read didn't finish
}

function readStore(): { events: Ev[]; history: HistoryStatus } {
  const states = [...store.chains.entries()];
  const oldest = Math.min(...states.map(([, s]) => s.ts));
  return {
    events: [...store.events.values()].sort(sortEvents),
    history: {
      upTo: Math.min(...LANES.map((l) => store.chains.get(l.key)!.ts)),
      current: Date.now() / 1000 - oldest < 180,
      failed: states.filter(([, s]) => s.failed).map(([k]) => laneByKey(k)?.short ?? "Lasna"),
    },
  };
}

export function useEvents() {
  const q = useQuery({
    queryKey: ["events"],
    queryFn: async () => {
      // don't hold the page for a long catch-up: show what there is, and the next poll adds the rest
      await Promise.race([refreshEvents(), new Promise((r) => setTimeout(r, 1500))]);
      return readStore();
    },
    initialData: readStore,
    initialDataUpdatedAt: 0,
    refetchInterval: 4000,
  });
  const { events, history } = q.data;
  const transfers = useMemo(() => deriveTransfers(events), [events]);
  // "loading" only if there is nothing saved to show yet
  return { events, transfers, history, isLoading: events.length === 0 && !history.current && !history.failed.length, isError: events.length === 0 && history.failed.length > 0 };
}

// ---------------------------------------------------------------- transfers

export interface TransferView {
  id: Hex;
  fromKey: string; // donor lane
  toKey: string; // lane that asked for more
  requested: bigint;
  actual?: bigint;
  requestedTs: number;
  releasedTs?: number;
  grantedTs?: number;
  doneTs?: number;
  triggerTs?: number; // the spend that crossed the watermark
  state: "requested" | "granting" | "done" | "expired";
  latency?: number; // seconds, spend to grant landed
  tx: { requested?: Hex; released?: Hex; granting?: Hex; granted?: Hex; done?: Hex };
}

export function deriveTransfers(events: Ev[]): TransferView[] {
  const map = new Map<string, TransferView>();
  const get = (id: Hex) => map.get(id);
  for (const e of events) {
    const id = (e.args.transferId ?? "") as Hex;
    if (e.kind === "requested") {
      const from = laneByChain(Number(e.args.fromChain))?.key ?? "?";
      const to = laneByChain(Number(e.args.toChain))?.key ?? "?";
      map.set(id, { id, fromKey: from, toKey: to, requested: e.args.amount, requestedTs: e.ts, state: "requested", tx: { requested: e.tx } });
    } else if (e.kind === "released") {
      const t = get(id);
      if (t) { t.releasedTs = e.ts; t.actual = e.args.actual; t.tx.released = e.tx; }
    } else if (e.kind === "granting") {
      const t = get(id);
      if (t) { t.state = t.state === "done" ? "done" : "granting"; t.tx.granting = e.tx; }
    } else if (e.kind === "granted") {
      const t = get(id);
      if (t) { t.grantedTs = e.ts; t.tx.granted = e.tx; }
    } else if (e.kind === "done") {
      const t = get(id);
      if (t) { t.state = "done"; t.doneTs = e.ts; t.tx.done = e.tx; }
    } else if (e.kind === "expired") {
      const t = get(id);
      if (t && t.state !== "done") t.state = "expired";
    }
  }
  const spends = events.filter((e) => e.kind === "spent");
  for (const t of map.values()) {
    const trigger = [...spends].reverse().find((s) => s.chain === t.toKey && s.ts <= t.requestedTs + 1);
    t.triggerTs = trigger?.ts;
    if (t.grantedTs && t.triggerTs) t.latency = Math.max(0, t.grantedTs - t.triggerTs);
  }
  return [...map.values()].sort((a, b) => b.requestedTs - a.requestedTs);
}
