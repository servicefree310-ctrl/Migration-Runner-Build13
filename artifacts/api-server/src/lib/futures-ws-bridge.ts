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

// pairId → symbol map, refreshed from DB every 5 min
let pairCache = new Map<number, string>();

async function loadPairCache(): Promise<void> {
  try {
    const { db, pairsTable } = await import("@workspace/db");
    const { eq } = await import("drizzle-orm");
    const rows = await db
      .select({ id: pairsTable.id, symbol: pairsTable.symbol })
      .from(pairsTable)
      .where(eq(pairsTable.futuresEnabled, true));
    const m = new Map<number, string>();
    for (const r of rows) m.set(r.id, r.symbol);
    pairCache = m;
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
