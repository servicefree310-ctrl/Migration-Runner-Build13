import { useState, useEffect, useRef, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { get, post, patch } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  BarChart, Bar, Cell,
} from "recharts";
import {
  TrendingUp, TrendingDown, Bot, ArrowUpRight, ArrowDownRight,
  DollarSign, Zap, RefreshCw, PiggyBank, Activity, Shield,
  Brain, Play, Pause, Plus, Minus, Settings2, CheckCircle2,
  Info, Wallet, BarChart2, Clock, Infinity, AlertCircle,
} from "lucide-react";

/* ─── Types ─────────────────────────────────────────────────────────────── */
interface Account {
  id: number; balance: number; totalDeposited: number; totalWithdrawn: number;
  totalEarned: number; dailyRatePct: number; status: string; reinvestMode: string;
  createdAt: string; spotBalance: number;
}

interface Trade {
  id: number; pair: string; side: string; strategy: string;
  entryPrice: number; exitPrice: number; amountUsdt: number;
  pnlUsdt: number; pnlPct: number; isWin: boolean;
  openedAt: string; closedAt: string;
}

interface Summary {
  totalEarned: number; balance: number; pnl24h: number; trades24h: number;
  wins24h: number; losses24h: number; winRate24h: number;
  dailyRatePct: number; reinvestMode: string;
}

/* ─── Helpers ────────────────────────────────────────────────────────────── */
function fmt(n: number, dp = 2) {
  return n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

function timeAgo(iso: string) {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

/* ─── Animated counter ───────────────────────────────────────────────────── */
function useCountUp(target: number, dp = 2) {
  const [val, setVal] = useState(target);
  const prev = useRef(target);
  useEffect(() => {
    if (Math.abs(target - prev.current) < 0.001) { setVal(target); return; }
    const steps = 20;
    const delta = (target - prev.current) / steps;
    let i = 0;
    const t = setInterval(() => {
      i++;
      setVal(v => +(v + delta).toFixed(dp));
      if (i >= steps) { clearInterval(t); setVal(target); prev.current = target; }
    }, 30);
    return () => clearInterval(t);
  }, [target, dp]);
  return val;
}

/* ─── Glow Orb ───────────────────────────────────────────────────────────── */
function GlowOrb({ color, size = 400, opacity = 0.05, className = "" }: {
  color: string; size?: number; opacity?: number; className?: string;
}) {
  return (
    <div className={`absolute rounded-full blur-3xl pointer-events-none ${className}`}
      style={{ width: size, height: size, background: color, opacity }} />
  );
}

/* ─── Pulsing dot ────────────────────────────────────────────────────────── */
function PulsingDot({ color = "#f59e0b" }: { color?: string }) {
  return (
    <span className="relative inline-flex w-2 h-2">
      <span className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-60" style={{ background: color }} />
      <span className="relative inline-flex rounded-full w-2 h-2" style={{ background: color }} />
    </span>
  );
}

/* ─── Trade Row ──────────────────────────────────────────────────────────── */
function TradeRow({ trade, isNew = false }: { trade: Trade; isNew?: boolean }) {
  const isWin = trade.isWin;
  return (
    <div className={`flex items-center gap-3 px-4 py-2.5 border-b border-border/30 last:border-0 transition-all duration-500 ${isNew ? "bg-amber-500/5" : ""}`}>
      {/* Pair + strategy */}
      <div className="flex items-center gap-2 w-[130px] shrink-0">
        <div className={`w-1.5 h-6 rounded-full shrink-0 ${trade.side === "buy" ? "bg-emerald-500" : "bg-rose-500"}`} />
        <div>
          <div className="text-[11px] font-bold text-white">{trade.pair}</div>
          <div className="text-[9px] text-muted-foreground truncate max-w-[110px]">{trade.strategy}</div>
        </div>
      </div>

      {/* Side badge */}
      <Badge className={`text-[9px] px-1.5 h-4 font-bold shrink-0 ${trade.side === "buy" ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" : "bg-rose-500/20 text-rose-400 border-rose-500/30"}`}>
        {trade.side.toUpperCase()}
      </Badge>

      {/* Amount */}
      <div className="flex-1 text-[11px] text-muted-foreground">
        ${fmt(trade.amountUsdt)} USDT
      </div>

      {/* PnL */}
      <div className={`flex items-center gap-1 text-[12px] font-bold shrink-0 ${isWin ? "text-emerald-400" : "text-rose-400"}`}>
        {isWin ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
        {isWin ? "+" : ""}{fmt(trade.pnlUsdt)} USDT
        <span className="text-[10px] opacity-70">({fmt(trade.pnlPct, 4)}%)</span>
      </div>

      {/* Time */}
      <div className="text-[10px] text-muted-foreground shrink-0 w-[55px] text-right">
        {timeAgo(trade.closedAt)}
      </div>
    </div>
  );
}

/* ─── Deposit / Withdraw Dialog ──────────────────────────────────────────── */
function FundsDialog({ open, mode, account, onClose, onDone }: {
  open: boolean; mode: "deposit" | "withdraw";
  account: Account | null; onClose: () => void; onDone: () => void;
}) {
  const [amount, setAmount] = useState("");
  const num = parseFloat(amount) || 0;
  const max = mode === "deposit" ? (account?.spotBalance ?? 0) : (account?.balance ?? 0);
  const min = mode === "deposit" ? 100 : 1;
  const isValid = num >= min && num <= max;

  const mut = useMutation({
    mutationFn: (amt: number) => post(`/auto-invest/${mode}`, { amount: amt }),
    onSuccess: () => {
      toast.success(mode === "deposit" ? `Deposited $${fmt(num)} USDT` : `Withdrawn $${fmt(num)} USDT`);
      setAmount("");
      onDone();
    },
    onError: (e: any) => toast.error(e?.message ?? "Failed"),
  });

  return (
    <Dialog open={open} onOpenChange={o => !o && onClose()}>
      <DialogContent className="bg-[#0d1117] border-border/40 text-white max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {mode === "deposit" ? <Plus className="w-5 h-5 text-emerald-400" /> : <Minus className="w-5 h-5 text-rose-400" />}
            {mode === "deposit" ? "Deposit to Auto-Invest" : "Withdraw from Auto-Invest"}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground text-sm">
            {mode === "deposit"
              ? `Minimum 100 USDT. Available: $${fmt(account?.spotBalance ?? 0)} USDT`
              : `Available: $${fmt(account?.balance ?? 0)} USDT`}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label className="text-sm">Amount (USDT)</Label>
            <div className="relative">
              <Input
                type="number" min={min} max={max} step="1"
                value={amount} onChange={e => setAmount(e.target.value)}
                placeholder={`Min ${min} USDT`}
                className="bg-white/5 border-white/10 text-white pr-16"
              />
              <button
                onClick={() => setAmount(String(Math.floor(max)))}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-amber-400 font-bold hover:text-amber-300"
              >MAX</button>
            </div>
          </div>

          <Slider
            min={min} max={Math.floor(max)} step={1} value={[num || min]}
            onValueChange={([v]) => setAmount(String(v))}
            className="accent-amber-500"
          />

          <div className="flex justify-between text-[11px] text-muted-foreground">
            <span>${fmt(min)} min</span>
            <span>${fmt(Math.floor(max))} max</span>
          </div>

          {mode === "deposit" && num >= 100 && (
            <div className="text-[11px] text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-3 py-2">
              Est. daily earnings: <strong>+${fmt(num * (account?.dailyRatePct ?? 0.75) / 100)} – ${fmt(num * Math.min((account?.dailyRatePct ?? 0.75) * 1.33, 1) / 100)} USDT</strong>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" className="border-white/10" onClick={onClose}>Cancel</Button>
          <Button
            disabled={!isValid || mut.isPending}
            onClick={() => mut.mutate(num)}
            className={mode === "deposit" ? "bg-emerald-500 hover:bg-emerald-600 text-white font-bold" : "bg-rose-500 hover:bg-rose-600 text-white font-bold"}
          >
            {mut.isPending ? <RefreshCw className="w-4 h-4 animate-spin" /> : null}
            {mode === "deposit" ? `Deposit $${fmt(num)}` : `Withdraw $${fmt(num)}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ─── Main Page ──────────────────────────────────────────────────────────── */
export default function AutoInvest() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [fundsMode, setFundsMode] = useState<"deposit" | "withdraw" | null>(null);

  const accountQ = useQuery<Account>({
    queryKey: ["auto-invest-account"],
    queryFn:  () => get<Account>("/auto-invest/account"),
    enabled:  !!user,
    refetchInterval: 15_000,
  });

  const tradesQ = useQuery<Trade[]>({
    queryKey: ["auto-invest-trades"],
    queryFn:  () => get<Trade[]>("/auto-invest/trades?limit=100"),
    enabled:  !!user,
    refetchInterval: 10_000,
  });

  const summaryQ = useQuery<Summary>({
    queryKey: ["auto-invest-summary"],
    queryFn:  () => get<Summary>("/auto-invest/summary"),
    enabled:  !!user,
    refetchInterval: 15_000,
  });

  const acct    = accountQ.data;
  const trades  = tradesQ.data ?? [];
  const summary = summaryQ.data;

  const cBalance   = useCountUp(acct?.balance ?? 0);
  const cEarned    = useCountUp(summary?.totalEarned ?? 0);
  const cPnl24     = useCountUp(summary?.pnl24h ?? 0);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["auto-invest-account"] });
    qc.invalidateQueries({ queryKey: ["auto-invest-trades"] });
    qc.invalidateQueries({ queryKey: ["auto-invest-summary"] });
  };

  const toggleMut = useMutation({
    mutationFn: (status: string) => patch("/auto-invest/settings", { status }),
    onSuccess: () => { invalidate(); toast.success("Updated"); },
    onError: (e: any) => toast.error(e?.message ?? "Failed"),
  });

  const reinvestMut = useMutation({
    mutationFn: (reinvestMode: string) => patch("/auto-invest/settings", { reinvestMode }),
    onSuccess: () => { invalidate(); toast.success("Profit mode updated"); },
    onError: (e: any) => toast.error(e?.message ?? "Failed"),
  });

  /* ── Earnings chart (last 20 trades cumulative) ── */
  const earningsChart = useMemo(() => {
    const sorted = [...trades].sort((a, b) => new Date(a.closedAt).getTime() - new Date(b.closedAt).getTime());
    let cum = (acct?.totalEarned ?? 0) - trades.reduce((s, t) => s + t.pnlUsdt, 0);
    return sorted.slice(-20).map(t => {
      cum += t.pnlUsdt;
      return {
        time: new Date(t.closedAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }),
        cumPnl: +cum.toFixed(4),
      };
    });
  }, [trades, acct]);

  /* ── Per-pair P&L ── */
  const pairPnl = useMemo(() => {
    const map: Record<string, number> = {};
    for (const t of trades) map[t.pair] = (map[t.pair] ?? 0) + t.pnlUsdt;
    return Object.entries(map)
      .map(([pair, pnl]) => ({ pair: pair.replace("/USDT", ""), pnl }))
      .sort((a, b) => b.pnl - a.pnl)
      .slice(0, 8);
  }, [trades]);

  const isActive = acct?.status === "active";
  const hasBalance = (acct?.balance ?? 0) >= 100;

  return (
    <div className="relative min-h-screen">
      {/* Background */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden z-0">
        <GlowOrb color="#f59e0b" size={500} opacity={0.04} className="-top-32 -left-20" />
        <GlowOrb color="#10b981" size={400} opacity={0.04} className="top-1/3 -right-32" />
        <GlowOrb color="#6366f1" size={300} opacity={0.03} className="bottom-1/4 left-1/3" />
      </div>

      <div className="relative z-10 container mx-auto px-4 py-6 max-w-7xl space-y-6">

        {/* ── Hero Card ── */}
        <div className="relative rounded-3xl border border-amber-500/20 bg-gradient-to-br from-card/90 to-card/60 backdrop-blur overflow-hidden p-6 sm:p-8">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-amber-500/50 to-transparent" />
            <div className="absolute -top-20 left-1/4 w-72 h-72 rounded-full blur-3xl" style={{ background: "#f59e0b", opacity: 0.07 }} />
            <div className="absolute -bottom-16 right-0 w-56 h-56 rounded-full blur-3xl" style={{ background: "#10b981", opacity: 0.06 }} />
          </div>

          <div className="relative flex flex-col lg:flex-row items-start justify-between gap-6">
            <div className="flex-1 min-w-0">
              {/* Title */}
              <div className="flex items-center gap-2 mb-3">
                {isActive && hasBalance
                  ? <><PulsingDot color="#10b981" /><span className="text-[10px] font-bold text-emerald-400 uppercase tracking-widest">AI Active</span></>
                  : <><div className="w-2 h-2 rounded-full bg-amber-500" /><span className="text-[10px] font-bold text-amber-400 uppercase tracking-widest">Auto Invest</span></>
                }
              </div>
              <div className="flex items-center gap-3 mb-2">
                <div className="w-10 h-10 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center">
                  <Brain className="w-5 h-5 text-amber-400" />
                </div>
                <div>
                  <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Auto Invest</h1>
                  <p className="text-muted-foreground text-sm">AI trades every 1–10 min across top pairs</p>
                </div>
              </div>

              {/* Feature pills */}
              <div className="flex flex-wrap gap-2 mt-4">
                {[
                  { icon: <Infinity className="w-3 h-3" />, text: "0.5–1% daily returns" },
                  { icon: <Bot className="w-3 h-3" />, text: "AI-powered trading" },
                  { icon: <Shield className="w-3 h-3" />, text: "Cancel anytime" },
                  { icon: <PiggyBank className="w-3 h-3" />, text: "Compound or credit INR" },
                ].map(f => (
                  <span key={f.text} className="flex items-center gap-1.5 text-[11px] text-muted-foreground bg-muted/30 border border-border/40 rounded-full px-3 py-1">
                    {f.icon} {f.text}
                  </span>
                ))}
              </div>
            </div>

            {/* Balance card */}
            <div className="w-full lg:w-auto shrink-0">
              <div className="rounded-2xl bg-white/5 border border-white/10 p-5 min-w-[240px]">
                <div className="text-[11px] text-muted-foreground mb-1 flex items-center gap-1.5">
                  <Wallet className="w-3 h-3" /> Investment Balance
                </div>
                <div className="text-3xl font-black text-white mb-1">
                  ${fmt(cBalance)}
                  <span className="text-sm font-normal text-muted-foreground ml-1">USDT</span>
                </div>
                {acct && (
                  <div className="text-[11px] text-muted-foreground">
                    Spot: <span className="text-white font-medium">${fmt(acct.spotBalance)} USDT</span>
                  </div>
                )}

                {/* Daily rate badge */}
                <div className="mt-3 flex items-center gap-2">
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 rounded-full px-2.5 py-0.5">
                    <TrendingUp className="w-3 h-3" /> {fmt(acct?.dailyRatePct ?? 0.75, 2)}% / day
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    ≈ ${fmt((acct?.balance ?? 0) * (acct?.dailyRatePct ?? 0.75) / 100)}/day
                  </span>
                </div>

                {/* Action buttons */}
                <div className="flex gap-2 mt-4">
                  <Button
                    size="sm"
                    className="flex-1 bg-amber-500 hover:bg-amber-600 text-black font-bold gap-1.5 h-8"
                    onClick={() => setFundsMode("deposit")}
                  >
                    <Plus className="w-3.5 h-3.5" /> Deposit
                  </Button>
                  <Button
                    size="sm" variant="outline"
                    className="flex-1 border-white/10 text-white hover:bg-white/5 gap-1.5 h-8"
                    onClick={() => setFundsMode("withdraw")}
                    disabled={!hasBalance}
                  >
                    <Minus className="w-3.5 h-3.5" /> Withdraw
                  </Button>
                </div>

                {/* Pause/Resume */}
                {hasBalance && (
                  <Button
                    size="sm" variant="outline"
                    className={`w-full mt-2 h-8 gap-1.5 text-xs border-white/10 ${isActive ? "hover:bg-amber-500/10 hover:text-amber-400" : "hover:bg-emerald-500/10 hover:text-emerald-400"}`}
                    onClick={() => toggleMut.mutate(isActive ? "paused" : "active")}
                    disabled={toggleMut.isPending}
                  >
                    {isActive ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                    {isActive ? "Pause AI" : "Resume AI"}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* ── Stat Row ── */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            {
              label: "Total Earned", icon: <DollarSign className="w-4 h-4 text-emerald-400" />,
              value: `$${fmt(cEarned)}`, sub: "All time",
            },
            {
              label: "24h P&L", icon: <Activity className="w-4 h-4 text-amber-400" />,
              value: `${cPnl24 >= 0 ? "+" : ""}$${fmt(cPnl24)}`,
              sub: `${summary?.trades24h ?? 0} trades`, color: cPnl24 >= 0 ? "#10b981" : "#f43f5e",
            },
            {
              label: "Win Rate", icon: <BarChart2 className="w-4 h-4 text-indigo-400" />,
              value: `${fmt(summary?.winRate24h ?? 0, 1)}%`,
              sub: `${summary?.wins24h ?? 0}W / ${summary?.losses24h ?? 0}L`,
            },
            {
              label: "Daily Rate", icon: <Zap className="w-4 h-4 text-amber-400" />,
              value: `${fmt(acct?.dailyRatePct ?? 0.75, 2)}%`,
              sub: `≈ ${fmt(((acct?.dailyRatePct ?? 0.75) * 365) / 100, 0)}% APY`,
            },
          ].map(s => (
            <div key={s.label} className="rounded-2xl border border-border/40 bg-card/60 backdrop-blur p-4">
              <div className="flex items-center gap-2 mb-2 text-[11px] text-muted-foreground">
                {s.icon} {s.label}
              </div>
              <div className="text-xl font-black" style={s.color ? { color: s.color } : { color: "#fff" }}>
                {s.value}
              </div>
              <div className="text-[10px] text-muted-foreground mt-0.5">{s.sub}</div>
            </div>
          ))}
        </div>

        {/* ── Main tabs ── */}
        <Tabs defaultValue="live">
          <TabsList className="bg-white/5 border border-white/10 p-1 gap-1">
            <TabsTrigger value="live" className="data-[state=active]:bg-amber-500 data-[state=active]:text-black font-medium text-sm gap-1.5">
              <Activity className="w-4 h-4" /> Live Trades
            </TabsTrigger>
            <TabsTrigger value="analytics" className="data-[state=active]:bg-amber-500 data-[state=active]:text-black font-medium text-sm gap-1.5">
              <BarChart2 className="w-4 h-4" /> Analytics
            </TabsTrigger>
            <TabsTrigger value="settings" className="data-[state=active]:bg-amber-500 data-[state=active]:text-black font-medium text-sm gap-1.5">
              <Settings2 className="w-4 h-4" /> Settings
            </TabsTrigger>
          </TabsList>

          {/* ── LIVE TRADES ── */}
          <TabsContent value="live" className="mt-4">
            <div className="rounded-2xl border border-border/40 bg-card/60 backdrop-blur overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3 border-b border-border/40">
                <div className="flex items-center gap-2">
                  <PulsingDot color="#10b981" />
                  <span className="text-sm font-semibold text-white">AI Trade Activity</span>
                  <Badge className="text-[9px] bg-emerald-500/15 text-emerald-400 border-emerald-500/30">{trades.length} trades</Badge>
                </div>
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <Clock className="w-3.5 h-3.5" />
                  Updates every 3 min
                </div>
              </div>

              {/* Column headers */}
              <div className="flex items-center gap-3 px-4 py-2 border-b border-border/20 bg-white/2">
                <div className="w-[130px] shrink-0 text-[10px] text-muted-foreground font-medium">PAIR / STRATEGY</div>
                <div className="w-14 shrink-0 text-[10px] text-muted-foreground font-medium">SIDE</div>
                <div className="flex-1 text-[10px] text-muted-foreground font-medium">VOLUME</div>
                <div className="text-[10px] text-muted-foreground font-medium">P&L</div>
                <div className="w-[55px] text-right text-[10px] text-muted-foreground font-medium">TIME</div>
              </div>

              {trades.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-16 text-center">
                  {hasBalance ? (
                    <>
                      <Bot className="w-10 h-10 text-amber-400/50 mb-3" />
                      <div className="text-sm text-muted-foreground">AI is warming up…</div>
                      <div className="text-xs text-muted-foreground mt-1">First trade will appear within 3 minutes</div>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-10 h-10 text-amber-400/50 mb-3" />
                      <div className="text-sm font-semibold text-white mb-1">No investment yet</div>
                      <div className="text-xs text-muted-foreground mb-4">Deposit at least $100 USDT to start auto investing</div>
                      <Button
                        size="sm"
                        className="bg-amber-500 hover:bg-amber-600 text-black font-bold gap-1.5"
                        onClick={() => setFundsMode("deposit")}
                      >
                        <Plus className="w-3.5 h-3.5" /> Deposit Now
                      </Button>
                    </>
                  )}
                </div>
              ) : (
                <div className="max-h-[480px] overflow-y-auto">
                  {trades.map((t, i) => <TradeRow key={t.id} trade={t} isNew={i === 0} />)}
                </div>
              )}
            </div>
          </TabsContent>

          {/* ── ANALYTICS ── */}
          <TabsContent value="analytics" className="mt-4 space-y-4">
            {/* Cumulative P&L chart */}
            <div className="rounded-2xl border border-border/40 bg-card/60 backdrop-blur p-5">
              <div className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <TrendingUp className="w-4 h-4 text-emerald-400" /> Cumulative Earnings
              </div>
              {earningsChart.length > 2 ? (
                <ResponsiveContainer width="100%" height={180}>
                  <AreaChart data={earningsChart}>
                    <defs>
                      <linearGradient id="pnlGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#10b981" stopOpacity={0.3} />
                        <stop offset="100%" stopColor="#10b981" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#ffffff08" />
                    <XAxis dataKey="time" tick={{ fill: "#64748b", fontSize: 9 }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fill: "#64748b", fontSize: 9 }} axisLine={false} tickLine={false} tickFormatter={v => "$" + fmt(v)} />
                    <Tooltip
                      contentStyle={{ background: "hsl(var(--card))", border: "1px solid hsl(var(--border))", borderRadius: 8, fontSize: 11 }}
                      formatter={(v: any) => ["$" + fmt(v), "Cumulative"]}
                    />
                    <Area type="monotone" dataKey="cumPnl" stroke="#10b981" strokeWidth={2} fill="url(#pnlGrad)" dot={false} />
                  </AreaChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-[180px] flex items-center justify-center text-muted-foreground text-sm">
                  Not enough data yet — keep your AI running
                </div>
              )}
            </div>

            {/* Per-pair P&L bars */}
            <div className="rounded-2xl border border-border/40 bg-card/60 backdrop-blur p-5">
              <div className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <BarChart2 className="w-4 h-4 text-amber-400" /> P&L by Pair
              </div>
              {pairPnl.length > 0 ? (
                <ResponsiveContainer width="100%" height={160}>
                  <BarChart data={pairPnl} barSize={24}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#ffffff08" />
                    <XAxis dataKey="pair" tick={{ fill: "#64748b", fontSize: 10 }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fill: "#64748b", fontSize: 10 }} axisLine={false} tickLine={false} tickFormatter={v => "$" + fmt(v, 2)} />
                    <Tooltip
                      contentStyle={{ background: "hsl(var(--card))", border: "1px solid hsl(var(--border))", borderRadius: 8, fontSize: 11 }}
                      formatter={(v: any) => ["$" + fmt(v), "P&L"]}
                    />
                    <Bar dataKey="pnl" radius={[4, 4, 0, 0]}>
                      {pairPnl.map((entry, i) => (
                        <Cell key={i} fill={entry.pnl >= 0 ? "#10b981" : "#f43f5e"} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-[160px] flex items-center justify-center text-muted-foreground text-sm">No data yet</div>
              )}
            </div>

            {/* Stats grid */}
            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
              {[
                { label: "Total Deposited", value: `$${fmt(acct?.totalDeposited ?? 0)}` },
                { label: "Total Withdrawn", value: `$${fmt(acct?.totalWithdrawn ?? 0)}` },
                { label: "Total Earned",    value: `$${fmt(summary?.totalEarned ?? 0)}`, color: "#10b981" },
                { label: "All-time Trades", value: trades.length.toString() },
                { label: "Win Trades",      value: trades.filter(t => t.isWin).length.toString(), color: "#10b981" },
                { label: "Loss Trades",     value: trades.filter(t => !t.isWin).length.toString(), color: "#f43f5e" },
              ].map(s => (
                <div key={s.label} className="rounded-xl border border-border/40 bg-white/5 p-3">
                  <div className="text-[10px] text-muted-foreground mb-1">{s.label}</div>
                  <div className="text-base font-bold" style={s.color ? { color: s.color } : { color: "#fff" }}>{s.value}</div>
                </div>
              ))}
            </div>
          </TabsContent>

          {/* ── SETTINGS ── */}
          <TabsContent value="settings" className="mt-4">
            <div className="rounded-2xl border border-border/40 bg-card/60 backdrop-blur p-5 space-y-6">
              <div className="text-sm font-semibold text-white mb-2">Profit Mode</div>

              {/* Reinvest toggle */}
              <div className="space-y-4">
                <div
                  onClick={() => acct?.reinvestMode !== "reinvest" && reinvestMut.mutate("reinvest")}
                  className={`flex items-center justify-between rounded-xl border p-4 cursor-pointer transition-all ${acct?.reinvestMode === "reinvest" ? "border-amber-500/50 bg-amber-500/10" : "border-border/40 hover:border-border/60"}`}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-amber-500/15 flex items-center justify-center">
                      <RefreshCw className="w-4 h-4 text-amber-400" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white flex items-center gap-2">
                        Reinvest (Compound)
                        {acct?.reinvestMode === "reinvest" && <CheckCircle2 className="w-4 h-4 text-amber-400" />}
                      </div>
                      <div className="text-[11px] text-muted-foreground">Profits stay in your investment wallet and compound daily</div>
                    </div>
                  </div>
                </div>

                <div
                  onClick={() => acct?.reinvestMode !== "inr" && reinvestMut.mutate("inr")}
                  className={`flex items-center justify-between rounded-xl border p-4 cursor-pointer transition-all ${acct?.reinvestMode === "inr" ? "border-emerald-500/50 bg-emerald-500/10" : "border-border/40 hover:border-border/60"}`}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-emerald-500/15 flex items-center justify-center">
                      <span className="text-emerald-400 font-black text-sm">₹</span>
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white flex items-center gap-2">
                        Credit to INR Wallet
                        {acct?.reinvestMode === "inr" && <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
                      </div>
                      <div className="text-[11px] text-muted-foreground">Each profit is converted and credited to your INR wallet in real-time</div>
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-2 p-3 rounded-xl bg-blue-500/5 border border-blue-500/20">
                  <Info className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
                  <div className="text-[11px] text-muted-foreground">
                    <span className="text-blue-400 font-semibold">Reinvest</span> grows your balance faster (compound effect).
                    <span className="text-emerald-400 font-semibold"> INR mode</span> credits every profit to your spendable INR wallet instantly — useful if you want regular income.
                  </div>
                </div>
              </div>

              <div className="pt-4 border-t border-border/40 space-y-3">
                <div className="text-sm font-semibold text-white">Engine Status</div>
                <div className="flex items-center justify-between rounded-xl border border-border/40 p-4">
                  <div className="flex items-center gap-3">
                    <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${isActive ? "bg-emerald-500/15" : "bg-amber-500/15"}`}>
                      {isActive ? <Play className="w-4 h-4 text-emerald-400" /> : <Pause className="w-4 h-4 text-amber-400" />}
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">
                        AI Engine: <span className={isActive ? "text-emerald-400" : "text-amber-400"}>{isActive ? "Running" : "Paused"}</span>
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {hasBalance ? "AI trades every 1–10 minutes" : "Deposit ≥$100 USDT to activate"}
                      </div>
                    </div>
                  </div>
                  <Switch
                    checked={isActive}
                    onCheckedChange={v => toggleMut.mutate(v ? "active" : "paused")}
                    disabled={!hasBalance || toggleMut.isPending}
                  />
                </div>
              </div>
            </div>
          </TabsContent>
        </Tabs>
      </div>

      {/* Funds dialog */}
      <FundsDialog
        open={!!fundsMode}
        mode={fundsMode ?? "deposit"}
        account={acct ?? null}
        onClose={() => setFundsMode(null)}
        onDone={() => { setFundsMode(null); invalidate(); }}
      />
    </div>
  );
}
