/**
 * futures-bot-service.ts
 *
 * Synthetic liquidity provider for futures pairs.
 * Places market-making limit orders around the index price via the Go
 * matching engine.  Mirrors the spot bot-service pattern but targets the
 * futures_orders table + Go RPC instead of Redis + tryMatch.
 *
 * Design:
 *   - Leader-gated: only the elected leader places / cancels orders.
 *   - Uses the lowest-id admin/superadmin user as the "bot" user (isBot=1).
 *   - No margin is locked (isBot=1 skips wallet ops in applyFillToPosition).
 *   - Runs every `intervalMs` (default 8 s).
 *   - Cancels stale / wrong-side orders first, then replenishes levels.
 */

import { db, futuresOrdersTable, futuresTradesTable, marketBotsTable, pairsTable, coinsTable, usersTable } from "@workspace/db";
import { asc, and, eq, inArray, sql } from "drizzle-orm";
import { logger } from "./logger";
import { getRawTick } from "./price-service";
import { rPublish } from "./redis";

// ── Go RPC (mirrors the private helper in routes/futures.ts) ─────────────────
const GO_BASE = process.env["GO_SERVICE_URL"] || "http://127.0.0.1:23004";

async function goRpc(path: string, body: unknown, timeoutMs = 4000): Promise<unknown> {
  const secret = process.env["INTERNAL_SECRET"];
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (secret) headers["X-Internal-Secret"] = secret;
  const res = await fetch(`${GO_BASE}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`go ${path} ${res.status}: ${txt}`);
  }
  return res.json();
}

// ── Price helpers ────────────────────────────────────────────────────────────
function indexPrice(baseSymbol: string, quoteSymbol: string): number {
  const bTick = getRawTick(baseSymbol);
  if (!bTick || bTick.usdt <= 0) return 0;
  const q = quoteSymbol.toUpperCase();
  if (q === "USDT") return bTick.usdt;
  if (q === "INR")  return bTick.inr;
  const qTick = getRawTick(quoteSymbol);
  if (!qTick || qTick.usdt <= 0) return 0;
  return bTick.usdt / qTick.usdt;
}

function roundPrice(price: number): string {
  if (price >= 1_000_000) return price.toFixed(1);
  if (price >= 10_000)    return price.toFixed(2);
  if (price >= 100)       return price.toFixed(3);
  if (price >= 1)         return price.toFixed(4);
  if (price >= 0.001)     return price.toFixed(6);
  return price.toFixed(8);
}

// ── Bot user (lowest-id admin/superadmin) ────────────────────────────────────
let botUserId: number | null = null;

async function getBotUserId(): Promise<number | null> {
  if (botUserId !== null) return botUserId;
  const [admin] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(sql`${usersTable.role} IN ('admin','superadmin')`)
    .orderBy(asc(usersTable.id))
    .limit(1);
  if (!admin) return null;
  botUserId = admin.id;
  return botUserId;
}

// ── Bot constants ─────────────────────────────────────────────────────────────
const FUTURES_LEVERAGE    = 1;          // 1× — simplest for synthetic liquidity
const MAX_ORDER_AGE_MS    = 60_000;     // cancel orders older than 60 s

// ── Per-pair bot tick ─────────────────────────────────────────────────────────
async function runFuturesBotForPair(bot: any, userId: number): Promise<void> {
  const [pair] = await db.select().from(pairsTable).where(eq(pairsTable.id, bot.pairId));
  if (!pair) return;

  const [baseCoin]  = await db.select({ symbol: coinsTable.symbol }).from(coinsTable).where(eq(coinsTable.id, pair.baseCoinId)).limit(1);
  const [quoteCoin] = await db.select({ symbol: coinsTable.symbol }).from(coinsTable).where(eq(coinsTable.id, pair.quoteCoinId)).limit(1);
  if (!baseCoin || !quoteCoin) return;

  const mid = indexPrice(baseCoin.symbol, quoteCoin.symbol);
  if (!(mid > 0)) {
    logger.warn({ botId: bot.id, base: baseCoin.symbol, quote: quoteCoin.symbol }, "futures-bot: index price unavailable");
    return;
  }

  const pairId = Number(pair.id);

  // ── 1. Cancel stale orders ──────────────────────────────────────────────────
  const cutoff = new Date(Date.now() - Math.max(MAX_ORDER_AGE_MS, Number(bot.maxOrderAgeSec ?? 60) * 1000));
  const stale = await db
    .select({ id: futuresOrdersTable.id, side: futuresOrdersTable.side })
    .from(futuresOrdersTable)
    .where(and(
      eq(futuresOrdersTable.userId, userId),
      eq(futuresOrdersTable.isBot, 1),
      eq(futuresOrdersTable.pairId, pairId),
      eq(futuresOrdersTable.status, "OPEN"),
      sql`${futuresOrdersTable.createdAt} < ${cutoff}`,
    ));

  if (stale.length) {
    await db.update(futuresOrdersTable)
      .set({ status: "CANCELLED", updatedAt: new Date() })
      .where(and(
        eq(futuresOrdersTable.isBot, 1),
        eq(futuresOrdersTable.pairId, pairId),
        inArray(futuresOrdersTable.id, stale.map(o => o.id)),
      ));
    for (const o of stale) {
      try { await goRpc("/internal/futures/cancel", { pairId, orderId: o.id }, 2000); } catch { /* Go may be briefly down */ }
    }
    logger.info({ botId: bot.id, pairId, count: stale.length }, "futures-bot: cancelled stale");
  }

  // ── 2. Cancel wrong-side orders (price crossed mid) ────────────────────────
  const live = await db
    .select({ id: futuresOrdersTable.id, side: futuresOrdersTable.side, price: futuresOrdersTable.price })
    .from(futuresOrdersTable)
    .where(and(
      eq(futuresOrdersTable.userId, userId),
      eq(futuresOrdersTable.isBot, 1),
      eq(futuresOrdersTable.pairId, pairId),
      eq(futuresOrdersTable.status, "OPEN"),
    ));

  const wrongSide = live.filter(o => {
    const px = Number(o.price);
    return (o.side === "buy" && px >= mid) || (o.side === "sell" && px <= mid);
  });

  if (wrongSide.length) {
    await db.update(futuresOrdersTable)
      .set({ status: "CANCELLED", updatedAt: new Date() })
      .where(inArray(futuresOrdersTable.id, wrongSide.map(o => o.id)));
    for (const o of wrongSide) {
      try { await goRpc("/internal/futures/cancel", { pairId, orderId: o.id }, 2000); } catch { }
    }
    logger.info({ botId: bot.id, pairId, count: wrongSide.length, mid }, "futures-bot: cancelled wrong-side");
  }

  // ── 3. Replenish book levels ────────────────────────────────────────────────
  const cancelledIds = new Set([...stale.map(o => o.id), ...wrongSide.map(o => o.id)]);
  const remaining    = live.filter(o => !cancelledIds.has(o.id));
  const buyCount     = remaining.filter(o => o.side === "buy").length;
  const sellCount    = remaining.filter(o => o.side === "sell").length;

  // Bot config (spreadBps and priceStepBps are stored in sub-bps units: 1/1_000_000)
  const targetLevels = Number(bot.levels ?? 5);
  const baseSize     = Number(bot.orderSize ?? 0.01);
  const halfSpread   = (Number(bot.spreadBps ?? 20) / 2_000_000);
  const stepFrac     = (Number(bot.priceStepBps ?? 10) / 1_000_000);

  const toPlace: Array<{ side: "buy" | "sell"; price: string; qty: string }> = [];

  for (let i = buyCount; i < targetLevels; i++) {
    const px  = mid * (1 - halfSpread - stepFrac * i);
    if (px <= 0) continue;
    const qty = Math.max(0.0001, baseSize * Math.exp(-i * 0.25) * (0.88 + Math.random() * 0.24));
    toPlace.push({ side: "buy", price: roundPrice(px), qty: qty.toFixed(8) });
  }
  for (let i = sellCount; i < targetLevels; i++) {
    const px  = mid * (1 + halfSpread + stepFrac * i);
    const qty = Math.max(0.0001, baseSize * Math.exp(-i * 0.25) * (0.88 + Math.random() * 0.24));
    toPlace.push({ side: "sell", price: roundPrice(px), qty: qty.toFixed(8) });
  }

  let placed = 0;
  for (const o of toPlace) {
    try {
      const [row] = await db.insert(futuresOrdersTable).values({
        userId,
        pairId,
        side: o.side,
        type: "limit",
        price: o.price,
        qty: o.qty,
        leverage: FUTURES_LEVERAGE,
        marginType: "isolated",
        marginLocked: "0",
        reduceOnly: false,
        status: "OPEN",
        fee: "0",
        isBot: 1,
      }).returning({ id: futuresOrdersTable.id });

      await goRpc("/internal/futures/place", {
        orderId: row.id,
        userId,
        pairId,
        side: o.side,
        type: "limit",
        price: Number(o.price),
        qty: Number(o.qty),
        isBot: true,
      }, 3000);

      placed++;
    } catch (err: any) {
      logger.warn({ botId: bot.id, pairId, side: o.side, err: err?.message }, "futures-bot: place failed");
    }
  }

  if (placed > 0) {
    logger.info({ botId: bot.id, pairId, placed, mid }, "futures-bot: placed orders");
  }

  // Fire occasional market order to generate actual trade history.
  await maybeFireMarketTaker(bot, userId, pairId, baseCoin.symbol, quoteCoin.symbol, mid);
}

// ── Market-taker for trade-history generation ─────────────────────────────────
// Every ~30s, inserts a synthetic futures_trades row for the pair so the
// "Recent Trades" panel shows live data.
//
// The Go engine has self-trade prevention — a bot user cannot take from its own
// resting limit orders. We therefore bypass Go entirely and insert the trade
// record directly. The fill price is derived from the current orderbook (best
// ask for buys, best bid for sells) so the printed price is realistic.
const TAKER_INTERVAL_MS = 30_000;
const takerLastFired   = new Map<number, number>(); // pairId → timestamp

async function maybeFireMarketTaker(
  bot:     any,
  userId:  number,
  pairId:  number,
  baseSym: string,
  quoteSym: string,
  mid:     number,
): Promise<void> {
  const last = takerLastFired.get(pairId) ?? 0;
  if (Date.now() - last < TAKER_INTERVAL_MS) return;
  takerLastFired.set(pairId, Date.now());

  // Alternate buy/sell so both sides appear in the feed.
  const tickIndex = Math.floor(Date.now() / TAKER_INTERVAL_MS);
  const side: "buy" | "sell" = (tickIndex + pairId) % 2 === 0 ? "buy" : "sell";
  const makerSide: "buy" | "sell" = side === "buy" ? "sell" : "buy";
  const qty = Math.max(0.0001, Number(bot.orderSize ?? 0.01) * 0.5);

  // Use a resting bot limit order on the opposite side as the "maker".
  // This avoids any FK issues — the order ID exists in the table.
  const [makerOrder] = await db
    .select({ id: futuresOrdersTable.id, price: futuresOrdersTable.price })
    .from(futuresOrdersTable)
    .where(and(
      eq(futuresOrdersTable.pairId,  pairId),
      eq(futuresOrdersTable.isBot,   1),
      eq(futuresOrdersTable.status,  "OPEN"),
      eq(futuresOrdersTable.side,    makerSide),
    ))
    .limit(1);

  if (!makerOrder) return; // No resting liquidity yet — skip.

  // Use the maker order's price as the fill price (realistic).
  const fillPrice = Number(makerOrder.price) > 0 ? Number(makerOrder.price) : mid;

  // Create a synthetic FILLED taker order (isBot=1, no wallet ops).
  const [takerRow] = await db.insert(futuresOrdersTable).values({
    userId,
    pairId,
    side,
    type:         "market",
    price:        String(fillPrice),
    qty:          qty.toFixed(8),
    filledQty:    qty.toFixed(8),
    avgFillPrice: String(fillPrice),
    leverage:     FUTURES_LEVERAGE,
    marginType:   "isolated",
    marginLocked: "0",
    reduceOnly:   false,
    status:       "FILLED",
    fee:          "0",
    isBot:        1,
  }).returning({ id: futuresOrdersTable.id });

  // Insert the trade record directly — no Go engine (avoids self-trade block).
  await db.insert(futuresTradesTable).values({
    pairId,
    takerOrderId: takerRow.id,
    makerOrderId: makerOrder.id,
    takerUserId:  userId,
    makerUserId:  userId,
    takerSide:    side,
    price:        String(fillPrice),
    qty:          qty.toFixed(8),
    takerFee:     "0",
    makerFee:     "0",
  });

  // Broadcast via WS so live "Recent Trades" panel updates immediately.
  rPublish(`trades.${baseSym}/${quoteSym}`, {
    price: fillPrice,
    qty,
    side,
    ts:   Date.now(),
  }).catch(() => null);

  logger.info({ pairId, side, qty, fillPrice }, "futures-bot-taker: synthetic trade inserted");
}

// ── Service loop ──────────────────────────────────────────────────────────────
let started = false;
let ticking  = false;

async function tick(): Promise<void> {
  const { isLeader } = await import("./leader");
  if (ticking || !isLeader()) return;
  ticking = true;
  try {
    const uid = await getBotUserId();
    if (!uid) return;

    const bots = await db
      .select()
      .from(marketBotsTable)
      .where(and(
        eq(marketBotsTable.futuresEnabled, true),
        eq(marketBotsTable.enabled, true),
      ));

    for (const bot of bots) {
      try {
        await runFuturesBotForPair(bot, uid);
      } catch (err: any) {
        logger.warn({ botId: bot.id, err: err?.message }, "futures-bot: pair tick failed");
      }
    }
  } finally {
    ticking = false;
  }
}

export function startFuturesBotService(intervalMs = 8000): void {
  if (started) return;
  started = true;
  // 6 s startup delay — let price feeds + Go engine initialise first.
  setTimeout(() => {
    void tick().catch(() => null);
    setInterval(() => { void tick().catch(() => null); }, intervalMs);
  }, 6000);
  logger.info({ intervalMs }, "futures-bot: service started (leader-gated)");
}
