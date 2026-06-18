import WebSocket from "ws";
import { logger } from "./logger";

type OBData = Record<string, unknown>;
type OBCallback = (symbol: string, data: OBData) => void;

const listeners = new Set<OBCallback>();

/** Register a callback for every futures orderbook update relayed from Go. Returns unsub fn. */
export function onFuturesOrderbook(cb: OBCallback): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

// pairId → symbol map, refreshed from DB every 5 min (symbol format: "BASE/QUOTE")
let pairCache    = new Map<number, string>();
// symbol → pairId reverse map (derived from pairCache)
let symToPairId  = new Map<string, number>();

/** Returns true when sym (e.g. "BTC/USDT") is a futures-enabled pair. */
export function isFuturesPair(sym: string): boolean { return symToPairId.has(sym); }

/** Returns the pairId for a futures symbol, or undefined if not found. */
export function getPairIdBySymbol(sym: string): number | undefined { return symToPairId.get(sym); }

async function loadPairCache(): Promise<void> {
  try {
    const { db, pairsTable, coinsTable } = await import("@workspace/db");
    const { eq, inArray } = await import("drizzle-orm");

    // Fetch all futures-enabled pairs with their coin IDs.
    const rows = await db
      .select({ id: pairsTable.id, baseCoinId: pairsTable.baseCoinId, quoteCoinId: pairsTable.quoteCoinId })
      .from(pairsTable)
      .where(eq(pairsTable.futuresEnabled, true));

    // Resolve coin symbols so we can build "BASE/QUOTE" format (e.g. "BTC/USDT").
    // The frontend uses this slash-separated format for WS subscriptions.
    const coinIds = [...new Set(rows.flatMap(r => [r.baseCoinId, r.quoteCoinId]))];
    const coins = coinIds.length
      ? await db.select({ id: coinsTable.id, symbol: coinsTable.symbol })
          .from(coinsTable)
          .where(inArray(coinsTable.id, coinIds))
      : [];
    const coinMap = new Map(coins.map(c => [c.id, c.symbol]));

    const m  = new Map<number, string>();
    const rm = new Map<string, number>();
    for (const r of rows) {
      const base  = coinMap.get(r.baseCoinId);
      const quote = coinMap.get(r.quoteCoinId);
      if (base && quote) {
        const sym = `${base}/${quote}`;
        m.set(r.id, sym);
        rm.set(sym, r.id);
      }
    }
    pairCache   = m;
    symToPairId = rm;
  } catch (err: any) {
    logger.warn({ err: err?.message }, "[futures-bridge] pair cache load failed");
  }
}

// Connect directly to the Go service WS on its local port (not through the shared proxy)
const GO_PORT = process.env.GO_SERVICE_PORT ?? "23004";
const GO_WS_URL = `ws://127.0.0.1:${GO_PORT}/ws`;

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let started = false;

function subscribeAll(): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  for (const pairId of pairCache.keys()) {
    try {
      ws.send(JSON.stringify({ type: "subscribe", channel: `futures.orderbook:${pairId}` }));
    } catch {}
  }
}

function connect(): void {
  if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return;
  try {
    ws = new WebSocket(GO_WS_URL);
  } catch {
    scheduleReconnect();
    return;
  }
  ws.on("open", () => {
    logger.info({ url: GO_WS_URL }, "[futures-bridge] connected to Go WS");
    subscribeAll();
  });
  ws.on("message", (raw) => {
    let payload: any;
    try { payload = JSON.parse(raw.toString()); } catch { return; }
    const channel: string | undefined = payload?.channel;
    const data = payload?.data;
    if (!channel || !data) return;
    const m = channel.match(/^futures\.orderbook:(\d+)$/);
    if (!m) return;
    const pairId = Number(m[1]);
    const symbol = pairCache.get(pairId);
    if (!symbol) return;
    for (const cb of listeners) { try { cb(symbol, data); } catch {} }
  });
  ws.on("close", () => {
    logger.info("[futures-bridge] Go WS closed — reconnecting in 3s");
    scheduleReconnect();
  });
  ws.on("error", () => {}); // close handler fires after error
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 3000);
}

/** Connect to Go's WS and start relaying futures orderbook updates. Safe to call multiple times. */
export async function startFuturesBridge(): Promise<void> {
  if (started) return;
  started = true;
  await loadPairCache();
  connect();
  // Refresh pair cache every 5 min to pick up newly enabled futures markets
  setInterval(() => {
    void loadPairCache().then(subscribeAll);
  }, 5 * 60_000);
  logger.info("[futures-bridge] started");
}
