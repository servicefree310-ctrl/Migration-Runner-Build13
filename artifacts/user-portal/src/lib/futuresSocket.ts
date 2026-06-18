import { useEffect, useRef, useState } from "react";
import type { NormalizedOrderbook } from "./marketSocket";

const protocol = typeof window !== "undefined" && window.location.protocol === "https:" ? "wss:" : "ws:";
const host = typeof window !== "undefined" ? window.location.host : "localhost";
const GO_WS_URL = `${protocol}//${host}/go-service/ws`;

class FuturesSocket {
  private ws: WebSocket | null = null;
  private subs = new Map<string, Set<(data: any) => void>>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private backoff = 1000;
  private closed = false;

  constructor() {
    if (typeof window !== "undefined") this.connect();
  }

  private connect() {
    if (this.closed) return;
    if (this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING) return;
    try {
      this.ws = new WebSocket(GO_WS_URL);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws.onopen = () => {
      this.backoff = 1000;
      this.startPing();
      for (const ch of this.subs.keys()) this.sendSubscribe(ch);
    };
    this.ws.onmessage = (event) => {
      let payload: any;
      try { payload = JSON.parse(event.data as string); } catch { return; }
      if (payload?.type === "pong") return;
      const ch: string | undefined = payload?.channel;
      if (!ch) return;
      const set = this.subs.get(ch);
      if (!set) return;
      for (const cb of set) cb(payload.data);
    };
    this.ws.onclose = () => {
      this.cleanupTimers();
      this.scheduleReconnect();
    };
    this.ws.onerror = () => {};
  }

  private sendSubscribe(channel: string) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try { this.ws.send(JSON.stringify({ type: "subscribe", channel })); } catch {}
  }

  private startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        try { this.ws.send(JSON.stringify({ type: "ping" })); } catch {}
      }
    }, 20_000);
  }

  private cleanupTimers() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private scheduleReconnect() {
    if (this.closed) return;
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.backoff = Math.min(this.backoff * 1.5, 30_000);
      this.connect();
    }, this.backoff);
  }

  subscribe(channel: string, cb: (data: any) => void): () => void {
    if (!this.subs.has(channel)) {
      this.subs.set(channel, new Set());
      this.sendSubscribe(channel);
    }
    this.subs.get(channel)!.add(cb);
    return () => {
      const set = this.subs.get(channel);
      if (set) {
        set.delete(cb);
        if (set.size === 0) this.subs.delete(channel);
      }
    };
  }
}

export const futuresSocket = typeof window !== "undefined" ? new FuturesSocket() : (null as any);

function normalizeBook(raw: any): NormalizedOrderbook {
  const toLevels = (arr: any[]): [number, number][] =>
    Array.isArray(arr)
      ? arr
          .map((lv: any): [number, number] => {
            if (Array.isArray(lv)) return [Number(lv[0]), Number(lv[1])];
            return [Number(lv?.price ?? lv?.p ?? 0), Number(lv?.qty ?? lv?.q ?? 0)];
          })
          .filter(([p, q]) => p > 0 && q > 0)
      : [];
  return { bids: toLevels(raw?.bids), asks: toLevels(raw?.asks), timestamp: Date.now() };
}

/**
 * Subscribe to the Go futures matching engine's live orderbook for a pair.
 * `snapshot` is the REST-fetched initial book (used until the first WS update arrives).
 * Once the first WS frame arrives it fully replaces the snapshot.
 */
export function useFuturesOrderbook(
  pairId: number | undefined,
  snapshot: NormalizedOrderbook | undefined,
): NormalizedOrderbook {
  const [book, setBook] = useState<NormalizedOrderbook>({ bids: [], asks: [] });
  const seeded = useRef(false);

  useEffect(() => {
    if (snapshot && !seeded.current) {
      seeded.current = true;
      setBook(snapshot);
    }
  }, [snapshot]);

  useEffect(() => {
    if (!pairId || !futuresSocket) return;
    const channel = `futures.orderbook:${pairId}`;
    return futuresSocket.subscribe(channel, (data: any) => {
      seeded.current = true;
      setBook(normalizeBook(data));
    });
  }, [pairId]);

  return book;
}
