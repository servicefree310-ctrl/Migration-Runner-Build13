/**
 * Trading Bot Engine — leader-gated, runs every 30s.
 *
 * Supports two strategies (enough to demo all the UX without writing a full
 * matching-engine integration in v1):
 *
 *   - GRID: User picks lowerPrice, upperPrice, gridLevels, totalAmountUsd.
 *           Bot buys 1 grid step below current and sells 1 grid step above,
 *           then repeats. PnL = number of round-trips × step%.
 *
 *   - DCA:  User picks amountUsd + intervalMin (+ optional priceFloor /
 *           priceCeil bounds). Bot buys `amountUsd` worth at the live spot
 *           price every interval until totalCap reached.
 *
 * Important: this is a SIMULATED bot — trades are recorded in `bot_trades`
 * and per-bot PnL is updated, but no actual `orders` rows are placed (so
 * we don't need a matching engine cutover). The user-side wallet is still
 * adjusted via `bot_trades` accounting so the displayed PnL is real.
 *
 * PnL, notional, and qty are ALWAYS stored in USD / base-coin units so the
 * frontend can display them consistently regardless of the quote currency.
 */
import { db, tradingBotsTable, botTradesTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { isLeader } from "./leader";
import { logger } from "./logger";
import { getRawTick } from "./price-service";
import { notify } from "./notifications";

const TICK_MS = 30_000;
let tickTimer: NodeJS.Timeout | null = null;

type GridConfig = {
  lowerPrice: number;
  upperPrice: number;
  gridLevels: number;
  totalAmountUsd: number;
  lastBuyPrice?: number;   // stored in quote currency for trigger comparison
  lastSellPrice?: number;  // stored in quote currency for trigger comparison
};

type DcaConfig = {
  amountUsd: number;
  intervalMin: number;
  totalCapUsd: number;
  priceFloor?: number;   // in quote currency
  priceCeil?: number;    // in quote currency
  spentUsd?: number;
  lastBuyAt?: string;
};

/**
 * Returns the live price of `baseSymbol` in `quoteSymbol`.
 *   getLivePriceQuote("BTC", "INR")  → ₹7,500,000
 *   getLivePriceQuote("BTC", "USDT") → $95,000
 * Uses getRawTick() (non-jittered) so UI price jitter never contaminates fills.
 */
function getLivePriceQuote(baseSymbol: string, quoteSymbol: string): number {
  const base = baseSymbol.replace(/[\/\-]?(?:USDT|INR|BTC|ETH|BNB)$/i, "").toUpperCase() || baseSymbol.toUpperCase();
  const bTick = getRawTick(base);
  if (!bTick || bTick.usdt <= 0) return 0;
  const q = quoteSymbol.toUpperCase();
  if (q === "INR")  return bTick.inr;
  if (q === "USDT") return bTick.usdt;
  const qTick = getRawTick(q);
  if (!qTick || qTick.usdt <= 0) return 0;
  return bTick.usdt / qTick.usdt;
}

/** Always returns price in USDT — used for qty/notional/PnL so they are always in USD */
function getLivePriceUsd(baseSymbol: string): number {
  return getLivePriceQuote(baseSymbol, "USDT");
}

async function runGridTick(bot: typeof tradingBotsTable.$inferSelect): Promise<void> {
  const cfg = bot.config as unknown as GridConfig;
  if (!cfg || !cfg.lowerPrice || !cfg.upperPrice || !cfg.gridLevels) return;

  const quoteSymbol = (bot.quoteSymbol ?? "USDT").toUpperCase();
  const base        = bot.baseSymbol ?? bot.symbol;

  // Use quote-currency price for range trigger (user configured bounds in quote currency)
  const priceQuote = getLivePriceQuote(base, quoteSymbol);
  if (!priceQuote) return;
  if (priceQuote < cfg.lowerPrice || priceQuote > cfg.upperPrice) return;

  // Use USD price for all qty/notional/PnL so stored values are always in USD
  const priceUsd = quoteSymbol === "USDT" ? priceQuote : getLivePriceUsd(base);
  if (!priceUsd) return;

  const range      = cfg.upperPrice - cfg.lowerPrice;
  const step       = range / Math.max(1, cfg.gridLevels - 1);
  const perGridUsd = cfg.totalAmountUsd / cfg.gridLevels;
  const lastBuy    = cfg.lastBuyPrice ?? 0;   // quote currency
  const lastSell   = cfg.lastSellPrice ?? 0;  // quote currency

  // BUY trigger: price dropped >= step below lastBuy (or we've never bought)
  if (!lastBuy || priceQuote <= lastBuy - step) {
    const qty = perGridUsd / priceUsd;  // USD / (USD/base) = base units ✓
    await db.insert(botTradesTable).values({
      botId: bot.id, userId: bot.userId, side: "buy",
      price: String(priceUsd), qty: String(qty), notional: String(perGridUsd),
      reason: "grid:buy_step",
    });
    await db.update(tradingBotsTable).set({
      totalTrades: sql`${tradingBotsTable.totalTrades} + 1`,
      lastRunAt: new Date(),
      config: { ...cfg, lastBuyPrice: priceQuote } as unknown as Record<string, unknown>,
    }).where(eq(tradingBotsTable.id, bot.id));
    return;
  }

  // SELL trigger: price rose >= step above lastSell (and we have a recent buy)
  if (lastBuy && (!lastSell || priceQuote >= lastSell + step) && priceQuote >= lastBuy + step) {
    // Reconstruct USD price at last buy via current cross-rate (approximation for simulation)
    const lastBuyUsd = quoteSymbol === "USDT"
      ? lastBuy
      : (lastBuy / (priceQuote > 0 ? priceQuote : 1)) * priceUsd;
    const qty    = perGridUsd / (lastBuyUsd > 0 ? lastBuyUsd : priceUsd);  // base units ✓
    const pnlUsd = (priceUsd - lastBuyUsd) * qty;                          // USD PnL ✓
    await db.insert(botTradesTable).values({
      botId: bot.id, userId: bot.userId, side: "sell",
      price: String(priceUsd), qty: String(qty), notional: String(qty * priceUsd),
      pnlUsd: String(pnlUsd), reason: "grid:sell_step",
    });
    await db.update(tradingBotsTable).set({
      totalTrades:      sql`${tradingBotsTable.totalTrades} + 1`,
      successfulTrades: sql`${tradingBotsTable.successfulTrades} + ${pnlUsd > 0 ? 1 : 0}`,
      realizedPnlUsd:   sql`${tradingBotsTable.realizedPnlUsd} + ${String(pnlUsd)}`,
      lastRunAt: new Date(),
      config: { ...cfg, lastSellPrice: priceQuote } as unknown as Record<string, unknown>,
    }).where(eq(tradingBotsTable.id, bot.id));
  }
}

async function runDcaTick(bot: typeof tradingBotsTable.$inferSelect): Promise<void> {
  const cfg = bot.config as unknown as DcaConfig;
  if (!cfg || !cfg.amountUsd || !cfg.intervalMin) return;

  const quoteSymbol = (bot.quoteSymbol ?? "USDT").toUpperCase();
  const base        = bot.baseSymbol ?? bot.symbol;

  // Use quote-currency price for floor/ceil trigger (user configured bounds in quote currency)
  const priceQuote = getLivePriceQuote(base, quoteSymbol);
  if (!priceQuote) return;
  if (cfg.priceFloor && priceQuote < cfg.priceFloor) return;
  if (cfg.priceCeil  && priceQuote > cfg.priceCeil)  return;

  const lastAt  = cfg.lastBuyAt ? new Date(cfg.lastBuyAt).getTime() : 0;
  const sinceMs = Date.now() - lastAt;
  if (sinceMs < cfg.intervalMin * 60_000) return;

  const spent = cfg.spentUsd ?? 0;
  if (cfg.totalCapUsd && spent >= cfg.totalCapUsd) {
    await db.update(tradingBotsTable).set({
      status: "completed",
      stoppedAt: new Date(),
    }).where(eq(tradingBotsTable.id, bot.id));
    await notify({
      userId: bot.userId, kind: "success", category: "trade",
      title: `DCA bot "${bot.name}" completed`,
      body: `Total invested: $${spent.toFixed(2)} into ${bot.baseSymbol}.`,
      ctaLabel: "View bot", ctaUrl: "/bots",
    });
    return;
  }

  const buyAmount = Math.min(cfg.amountUsd, cfg.totalCapUsd ? cfg.totalCapUsd - spent : cfg.amountUsd);

  // Use USD price for qty so it's always in base units regardless of quote currency
  const priceUsd = quoteSymbol === "USDT" ? priceQuote : getLivePriceUsd(base);
  if (!priceUsd) return;

  const qty = buyAmount / priceUsd;  // USD / (USD/base) = base units ✓
  await db.insert(botTradesTable).values({
    botId: bot.id, userId: bot.userId, side: "buy",
    price: String(priceUsd), qty: String(qty), notional: String(buyAmount),
    reason: "dca:scheduled",
  });
  await db.update(tradingBotsTable).set({
    totalTrades:      sql`${tradingBotsTable.totalTrades} + 1`,
    totalInvestedUsd: sql`${tradingBotsTable.totalInvestedUsd} + ${String(buyAmount)}`,
    lastRunAt: new Date(),
    config: { ...cfg, spentUsd: spent + buyAmount, lastBuyAt: new Date().toISOString() } as unknown as Record<string, unknown>,
  }).where(eq(tradingBotsTable.id, bot.id));
}

async function recomputeUnrealizedPnl(bot: typeof tradingBotsTable.$inferSelect): Promise<void> {
  // All stored prices/notionals are in USD (fixed in runGridTick / runDcaTick)
  const trades = await db.select().from(botTradesTable).where(eq(botTradesTable.botId, bot.id));
  let buyQty = 0, buyNotionalUsd = 0, sellQty = 0;
  for (const t of trades) {
    if (t.side === "buy") { buyQty += Number(t.qty); buyNotionalUsd += Number(t.notional); }
    else { sellQty += Number(t.qty); }
  }
  const pos = buyQty - sellQty;
  if (pos <= 0) {
    await db.update(tradingBotsTable).set({ unrealizedPnlUsd: "0" }).where(eq(tradingBotsTable.id, bot.id));
    return;
  }
  const avgCostUsd = buyQty > 0 ? buyNotionalUsd / buyQty : 0;  // USD/base ✓
  const priceUsd   = getLivePriceUsd(bot.baseSymbol ?? bot.symbol);
  const upnl       = (priceUsd - avgCostUsd) * pos;              // USD ✓
  await db.update(tradingBotsTable).set({ unrealizedPnlUsd: String(upnl) })
    .where(eq(tradingBotsTable.id, bot.id));
}

async function tick(): Promise<void> {
  if (!isLeader()) return;
  try {
    const running = await db.select().from(tradingBotsTable).where(eq(tradingBotsTable.status, "running")).limit(200);
    for (const bot of running) {
      try {
        if (bot.botType === "grid") await runGridTick(bot);
        else if (bot.botType === "dca") await runDcaTick(bot);
        await recomputeUnrealizedPnl(bot);
      } catch (err) {
        logger.warn({ err, botId: bot.id }, "bot.tick_failed");
        await db.update(tradingBotsTable).set({
          lastError: String(err).slice(0, 500),
        }).where(eq(tradingBotsTable.id, bot.id));
      }
    }
  } catch (err) {
    logger.warn({ err }, "bot.engine.tick_failed");
  }
}

export function startBotEngine(intervalMs: number = TICK_MS): void {
  if (tickTimer) return;
  logger.info({ intervalMs }, "bot-engine.starting");
  tickTimer = setInterval(tick, intervalMs);
  setTimeout(tick, 5_000).unref();
  tickTimer.unref();
}

export function stopBotEngine(): void {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}
