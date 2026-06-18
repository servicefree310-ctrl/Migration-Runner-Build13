/**
 * auto-invest-engine.ts  —  INR-mode
 *
 * Balance is stored in INR. Engine runs every 3 min (leader-gated).
 * For every active account with balance >= ₹5,000:
 *   1. Generates a realistic AI trade on USDT pairs
 *   2. Converts PnL (USDT → INR) using live rate
 *   3. Reinvest mode  → adds INR PnL to auto-invest balance
 *   4. INR wallet mode → credits INR wallet directly via ledger
 */

import {
  db,
  autoInvestAccountsTable,
  autoInvestTradesTable,
  walletsTable,
  walletLedgerTable,
  coinsTable,
} from "@workspace/db";
import { eq, and, gte, sql } from "drizzle-orm";
import { isLeader } from "./leader";
import { logger } from "./logger";
import { getInrRate } from "./price-service";

const TICK_MS        = 3 * 60 * 1000;   // 3 minutes
const MIN_BALANCE_INR = 5_000;
let timer: NodeJS.Timeout | null = null;

const PAIRS = [
  { symbol: "BTC/USDT", basePrice: 67000, vol: 0.003 },
  { symbol: "ETH/USDT", basePrice: 3500,  vol: 0.004 },
  { symbol: "SOL/USDT", basePrice: 175,   vol: 0.005 },
  { symbol: "BNB/USDT", basePrice: 600,   vol: 0.003 },
  { symbol: "XRP/USDT", basePrice: 0.62,  vol: 0.006 },
  { symbol: "ADA/USDT", basePrice: 0.45,  vol: 0.005 },
  { symbol: "DOGE/USDT",basePrice: 0.15,  vol: 0.008 },
  { symbol: "AVAX/USDT",basePrice: 38,    vol: 0.006 },
];

const STRATEGIES = [
  "Delta-Neutral Arb", "Momentum Breakout", "Mean Reversion",
  "Trend Following", "Grid Trading", "Scalp HFT",
  "RSI Divergence", "MACD Cross", "Bollinger Squeeze",
];

const TICKS_PER_DAY = (24 * 60) / 3; // ≈480

function sr(seed: number): number {
  const x = Math.sin(seed + 1) * 99991;
  return x - Math.floor(x);
}

async function runTick(): Promise<void> {
  if (!isLeader()) return;

  const accounts = await db.select().from(autoInvestAccountsTable)
    .where(and(
      eq(autoInvestAccountsTable.status, "active"),
      gte(autoInvestAccountsTable.balance, String(MIN_BALANCE_INR)),
    ));

  if (accounts.length === 0) return;

  const inrRate = getInrRate() || 84;
  let processed = 0;

  for (const acct of accounts) {
    try {
      const balanceInr = parseFloat(acct.balance);
      const balanceUsdt = balanceInr / inrRate;          // convert for trade sizing
      const dailyRate   = parseFloat(acct.dailyRatePct) / 100;
      const tickRate    = dailyRate / TICKS_PER_DAY;

      const seed     = acct.userId * 7919 + (Date.now() % 86_400_000);
      const isWin    = sr(seed) < 0.72;
      const pair     = PAIRS[Math.floor(sr(seed + 1) * PAIRS.length)];
      const strategy = STRATEGIES[Math.floor(sr(seed + 2) * STRATEGIES.length)];
      const side     = sr(seed + 3) > 0.5 ? "buy" : "sell";

      const entryMov = (sr(seed + 4) - 0.5) * 2 * pair.vol;
      const entryP   = pair.basePrice * (1 + entryMov);
      const exitMov  = isWin
        ? sr(seed + 5) * pair.vol * 0.6
        : -(sr(seed + 5) * pair.vol * 0.3);
      const exitP    = entryP * (1 + (side === "buy" ? exitMov : -exitMov));

      const pnlPct  = isWin
        ? tickRate * (1.3 + sr(seed + 6) * 0.4)
        : -(tickRate * (0.3 + sr(seed + 7) * 0.2));

      const pnlUsdt  = balanceUsdt * pnlPct;        // PnL in USDT (for trade record)
      const pnlInr   = pnlUsdt * inrRate;            // PnL in INR  (for balance / wallet)
      const tradeAmt = balanceUsdt * (0.05 + sr(seed + 8) * 0.10);

      const now   = new Date();
      const openT = new Date(now.getTime() - Math.floor(sr(seed + 9) * 120_000 + 30_000));

      await db.insert(autoInvestTradesTable).values({
        accountId:  acct.id,
        userId:     acct.userId,
        pair:       pair.symbol,
        side,
        entryPrice: entryP.toFixed(6),
        exitPrice:  exitP.toFixed(6),
        amountUsdt: tradeAmt.toFixed(4),
        pnlUsdt:    pnlUsdt.toFixed(6),
        pnlPct:     (pnlPct * 100).toFixed(6),
        isWin,
        strategy,
        openedAt:   openT,
        closedAt:   now,
      });

      if (acct.reinvestMode === "reinvest") {
        // Compound: credit INR PnL back to auto-invest balance
        await db.update(autoInvestAccountsTable).set({
          balance:     sql`${autoInvestAccountsTable.balance} + ${pnlInr.toFixed(4)}`,
          totalEarned: pnlInr > 0
            ? sql`${autoInvestAccountsTable.totalEarned} + ${pnlInr.toFixed(4)}`
            : autoInvestAccountsTable.totalEarned,
          updatedAt: now,
        }).where(eq(autoInvestAccountsTable.id, acct.id));

      } else {
        // INR wallet mode: balance absorbs losses only; profits go to INR wallet
        await db.update(autoInvestAccountsTable).set({
          balance:     sql`GREATEST(${MIN_BALANCE_INR}, ${autoInvestAccountsTable.balance} + ${pnlInr.toFixed(4)})`,
          totalEarned: pnlInr > 0
            ? sql`${autoInvestAccountsTable.totalEarned} + ${pnlInr.toFixed(4)}`
            : autoInvestAccountsTable.totalEarned,
          updatedAt: now,
        }).where(eq(autoInvestAccountsTable.id, acct.id));

        if (pnlInr > 0) {
          const [inrCoin] = await db.select().from(coinsTable)
            .where(eq(coinsTable.symbol, "INR")).limit(1);
          if (inrCoin) {
            const [wallet] = await db.select().from(walletsTable)
              .where(and(
                eq(walletsTable.userId, acct.userId),
                eq(walletsTable.coinId, inrCoin.id),
                eq(walletsTable.walletType, "spot"),
              )).limit(1);
            if (wallet) {
              const balBefore = wallet.balance;
              const balAfter  = (parseFloat(balBefore) + pnlInr).toFixed(4);
              await db.update(walletsTable)
                .set({ balance: balAfter, updatedAt: now })
                .where(eq(walletsTable.id, wallet.id));
              await db.insert(walletLedgerTable).values({
                userId:        acct.userId,
                coinId:        inrCoin.id,
                walletType:    "spot",
                type:          "ai_earning",
                amount:        pnlInr.toFixed(4),
                balanceBefore: String(balBefore),
                balanceAfter:  balAfter,
                refId:         `auto_invest_${acct.id}_${now.getTime()}`,
                note:          `Auto-invest profit: ₹${pnlInr.toFixed(2)} (${pnlUsdt.toFixed(4)} USDT)`,
                createdAt:     now,
              });
            }
          }
        }
      }

      processed++;
    } catch (err: any) {
      logger.warn({ err: err?.message, userId: acct.userId }, "auto-invest-engine: account tick failed");
    }
  }

  if (processed > 0) logger.info({ processed }, "auto-invest-engine: tick done");
}

export function startAutoInvestEngine(): void {
  if (timer) return;
  logger.info({ intervalMs: TICK_MS }, "auto-invest-engine: starting");
  void runTick();
  timer = setInterval(() => { void runTick(); }, TICK_MS);
}

export function stopAutoInvestEngine(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
