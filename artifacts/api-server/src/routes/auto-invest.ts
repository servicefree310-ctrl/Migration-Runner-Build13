/**
 * Auto-Invest wallet API
 *
 * GET  /auto-invest/account          — get account status + stats
 * POST /auto-invest/deposit          — deposit USDT (min 100)
 * POST /auto-invest/withdraw         — withdraw USDT to spot
 * PATCH /auto-invest/settings        — change reinvest_mode, pause/resume
 * GET  /auto-invest/trades           — recent AI trades
 * GET  /auto-invest/summary          — daily P&L summary
 */

import { Router, type IRouter } from "express";
import {
  db,
  autoInvestAccountsTable,
  autoInvestTradesTable,
  walletsTable,
  walletLedgerTable,
  coinsTable,
} from "@workspace/db";
import { eq, and, desc, sql, gte } from "drizzle-orm";
import { requireAuth } from "../middlewares/auth";

const router: IRouter = Router();

const MIN_DEPOSIT = 100;

async function getUsdtCoin() {
  const [c] = await db.select().from(coinsTable).where(eq(coinsTable.symbol, "USDT")).limit(1);
  return c ?? null;
}

async function getOrCreateAccount(userId: number) {
  const [acct] = await db.select().from(autoInvestAccountsTable)
    .where(eq(autoInvestAccountsTable.userId, userId)).limit(1);
  if (acct) return acct;

  const rate = (0.5 + Math.random() * 0.5).toFixed(4);
  const [created] = await db.insert(autoInvestAccountsTable)
    .values({ userId, dailyRatePct: rate }).returning();
  return created;
}

/* ── GET /auto-invest/account ────────────────────────────────────────────── */
router.get("/auto-invest/account", requireAuth, async (req: any, res): Promise<void> => {
  const userId = req.user.id;
  const acct   = await getOrCreateAccount(userId);
  const usdt   = await getUsdtCoin();

  let spotBalance = 0;
  if (usdt) {
    const [w] = await db.select().from(walletsTable)
      .where(and(eq(walletsTable.userId, userId), eq(walletsTable.coinId, usdt.id), eq(walletsTable.walletType, "spot"))).limit(1);
    spotBalance = parseFloat(w?.balance ?? "0");
  }

  res.json({
    id:             acct.id,
    balance:        parseFloat(acct.balance),
    totalDeposited: parseFloat(acct.totalDeposited),
    totalWithdrawn: parseFloat(acct.totalWithdrawn),
    totalEarned:    parseFloat(acct.totalEarned),
    dailyRatePct:   parseFloat(acct.dailyRatePct),
    status:         acct.status,
    reinvestMode:   acct.reinvestMode,
    createdAt:      acct.createdAt instanceof Date ? acct.createdAt.toISOString() : acct.createdAt,
    spotBalance,
  });
});

/* ── POST /auto-invest/deposit ───────────────────────────────────────────── */
router.post("/auto-invest/deposit", requireAuth, async (req: any, res): Promise<void> => {
  const userId = req.user.id;
  const amount = parseFloat(req.body?.amount);

  if (!amount || amount < MIN_DEPOSIT) {
    res.status(400).json({ error: `Minimum deposit is ${MIN_DEPOSIT} USDT` }); return;
  }

  const usdt = await getUsdtCoin();
  if (!usdt) { res.status(500).json({ error: "USDT coin not found" }); return; }

  await db.transaction(async tx => {
    const [wallet] = await tx.select().from(walletsTable)
      .where(and(eq(walletsTable.userId, userId), eq(walletsTable.coinId, usdt.id), eq(walletsTable.walletType, "spot")))
      .limit(1);

    if (!wallet || parseFloat(wallet.balance) < amount) {
      const e: any = new Error(`Insufficient USDT balance`); e.code = 400; throw e;
    }

    const balBefore = wallet.balance;
    const balAfter  = (parseFloat(balBefore) - amount).toFixed(8);

    await tx.update(walletsTable)
      .set({ balance: balAfter, updatedAt: new Date() })
      .where(eq(walletsTable.id, wallet.id));

    await tx.insert(walletLedgerTable).values({
      userId, coinId: usdt.id, walletType: "spot",
      type: "transfer_out", amount: String(-amount),
      balanceBefore: balBefore, balanceAfter: balAfter,
      refId: `auto_invest_deposit_${userId}_${Date.now()}`,
      note: `Auto-invest deposit: ${amount} USDT`,
    });

    const acct = await getOrCreateAccount(userId);
    await tx.update(autoInvestAccountsTable).set({
      balance:        sql`${autoInvestAccountsTable.balance} + ${amount.toFixed(8)}`,
      totalDeposited: sql`${autoInvestAccountsTable.totalDeposited} + ${amount.toFixed(8)}`,
      status:         "active",
      updatedAt:      new Date(),
    }).where(eq(autoInvestAccountsTable.id, acct.id));
  });

  const acct = await getOrCreateAccount(userId);
  res.json({ success: true, balance: parseFloat(acct.balance) });
});

/* ── POST /auto-invest/withdraw ──────────────────────────────────────────── */
router.post("/auto-invest/withdraw", requireAuth, async (req: any, res): Promise<void> => {
  const userId = req.user.id;
  const amount = parseFloat(req.body?.amount);

  if (!amount || amount <= 0) {
    res.status(400).json({ error: "Invalid withdrawal amount" }); return;
  }

  const usdt = await getUsdtCoin();
  if (!usdt) { res.status(500).json({ error: "USDT coin not found" }); return; }

  const [acct] = await db.select().from(autoInvestAccountsTable)
    .where(eq(autoInvestAccountsTable.userId, userId)).limit(1);

  if (!acct) { res.status(404).json({ error: "Auto-invest account not found" }); return; }
  if (parseFloat(acct.balance) < amount) {
    res.status(400).json({ error: `Insufficient auto-invest balance` }); return;
  }

  const remaining = parseFloat(acct.balance) - amount;

  await db.transaction(async tx => {
    await tx.update(autoInvestAccountsTable).set({
      balance:        String(remaining.toFixed(8)),
      totalWithdrawn: sql`${autoInvestAccountsTable.totalWithdrawn} + ${amount.toFixed(8)}`,
      status:         remaining < MIN_DEPOSIT ? "paused" : acct.status,
      updatedAt:      new Date(),
    }).where(eq(autoInvestAccountsTable.id, acct.id));

    const [wallet] = await tx.select().from(walletsTable)
      .where(and(eq(walletsTable.userId, userId), eq(walletsTable.coinId, usdt.id), eq(walletsTable.walletType, "spot")))
      .limit(1);

    const balBefore = wallet?.balance ?? "0";
    const balAfter  = (parseFloat(balBefore) + amount).toFixed(8);

    if (wallet) {
      await tx.update(walletsTable).set({ balance: balAfter, updatedAt: new Date() }).where(eq(walletsTable.id, wallet.id));
    } else {
      await tx.insert(walletsTable).values({ userId, coinId: usdt.id, walletType: "spot", balance: balAfter, locked: "0" });
    }

    await tx.insert(walletLedgerTable).values({
      userId, coinId: usdt.id, walletType: "spot",
      type: "transfer_in", amount: String(amount),
      balanceBefore: balBefore, balanceAfter: balAfter,
      refId: `auto_invest_withdrawal_${userId}_${Date.now()}`,
      note: `Auto-invest withdrawal: ${amount} USDT`,
    });
  });

  const [updated] = await db.select().from(autoInvestAccountsTable)
    .where(eq(autoInvestAccountsTable.userId, userId)).limit(1);
  res.json({ success: true, balance: parseFloat(updated?.balance ?? "0") });
});

/* ── PATCH /auto-invest/settings ─────────────────────────────────────────── */
router.patch("/auto-invest/settings", requireAuth, async (req: any, res): Promise<void> => {
  const userId = req.user.id;
  const { reinvestMode, status } = req.body ?? {};

  const [acct] = await db.select().from(autoInvestAccountsTable)
    .where(eq(autoInvestAccountsTable.userId, userId)).limit(1);
  if (!acct) { res.status(404).json({ error: "Account not found" }); return; }

  const upd: Record<string, any> = { updatedAt: new Date() };
  if (reinvestMode === "reinvest" || reinvestMode === "inr") upd.reinvestMode = reinvestMode;
  if (status === "active" || status === "paused") upd.status = status;

  const [updated] = await db.update(autoInvestAccountsTable).set(upd)
    .where(eq(autoInvestAccountsTable.id, acct.id)).returning();
  res.json({ reinvestMode: updated.reinvestMode, status: updated.status });
});

/* ── GET /auto-invest/trades ─────────────────────────────────────────────── */
router.get("/auto-invest/trades", requireAuth, async (req: any, res): Promise<void> => {
  const userId = req.user.id;
  const limit  = Math.min(parseInt(String(req.query.limit ?? "50"), 10), 200);

  const trades = await db.select().from(autoInvestTradesTable)
    .where(eq(autoInvestTradesTable.userId, userId))
    .orderBy(desc(autoInvestTradesTable.closedAt))
    .limit(limit);

  res.json(trades.map(t => ({
    id:         t.id,
    pair:       t.pair,
    side:       t.side,
    strategy:   t.strategy,
    entryPrice: parseFloat(t.entryPrice),
    exitPrice:  parseFloat(t.exitPrice),
    amountUsdt: parseFloat(t.amountUsdt),
    pnlUsdt:    parseFloat(t.pnlUsdt),
    pnlPct:     parseFloat(t.pnlPct),
    isWin:      t.isWin,
    openedAt:   t.openedAt instanceof Date ? t.openedAt.toISOString() : t.openedAt,
    closedAt:   t.closedAt instanceof Date ? t.closedAt.toISOString() : t.closedAt,
  })));
});

/* ── GET /auto-invest/summary ────────────────────────────────────────────── */
router.get("/auto-invest/summary", requireAuth, async (req: any, res): Promise<void> => {
  const userId  = req.user.id;
  const since24 = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [acct] = await db.select().from(autoInvestAccountsTable)
    .where(eq(autoInvestAccountsTable.userId, userId)).limit(1);

  const recent = await db.select().from(autoInvestTradesTable)
    .where(and(
      eq(autoInvestTradesTable.userId, userId),
      gte(autoInvestTradesTable.closedAt, since24),
    ));

  const wins   = recent.filter(t => t.isWin).length;
  const losses = recent.filter(t => !t.isWin).length;
  const pnl24h = recent.reduce((s, t) => s + parseFloat(t.pnlUsdt), 0);

  res.json({
    totalEarned:    parseFloat(acct?.totalEarned ?? "0"),
    balance:        parseFloat(acct?.balance ?? "0"),
    pnl24h,
    trades24h:      recent.length,
    wins24h:        wins,
    losses24h:      losses,
    winRate24h:     recent.length > 0 ? (wins / recent.length) * 100 : 0,
    dailyRatePct:   parseFloat(acct?.dailyRatePct ?? "0.75"),
    reinvestMode:   acct?.reinvestMode ?? "reinvest",
  });
});

export default router;
