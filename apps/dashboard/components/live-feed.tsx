"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/status-badge";

interface FeedItem {
  type: string;
  tenantId: string;
  eventId?: string | null;
  targetId?: string;
  outcome?: string;
  httpStatus?: number | null;
  attemptNumber?: number;
  reason?: string;
  at: string;
}

const EVENT_TYPES = [
  "event.received",
  "event.duplicate",
  "delivery.attempted",
  "event.delivered",
  "event.dead_lettered",
  "event.replayed",
  "circuit.opened",
];

/**
 * Live updates via Server-Sent Events. The browser connects to the
 * dashboard's own /api/stream route (same origin), which authenticates to the
 * PulseHook API server-side — no key or ticket is ever exposed to the page.
 */
export function LiveFeed() {
  const [items, setItems] = useState<FeedItem[]>([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const source = new EventSource("/api/stream");
    source.addEventListener("ready", () => setConnected(true));
    const onEvent = (e: MessageEvent<string>) => {
      try {
        const item = JSON.parse(e.data) as FeedItem;
        setItems((prev) => [item, ...prev].slice(0, 50));
      } catch {
        // ignore malformed frames
      }
    };
    for (const t of EVENT_TYPES) source.addEventListener(t, onEvent as EventListener);
    source.onerror = () => setConnected(false);
    return () => source.close();
  }, []);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Live activity
          <span className={`h-2 w-2 rounded-full ${connected ? "bg-emerald-500" : "bg-muted-foreground"}`} />
        </CardTitle>
        <CardDescription>{connected ? "Streaming via SSE" : "Connecting…"}</CardDescription>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Waiting for webhook activity…</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {items.map((item, i) => (
              <li key={`${item.at}-${i}`} className="flex flex-wrap items-center gap-2" data-testid="feed-item">
                <span className="font-mono text-xs text-muted-foreground">{item.at.slice(11, 19)}</span>
                <span className="font-medium">{item.type}</span>
                {item.outcome && <StatusBadge value={item.outcome} />}
                {item.httpStatus != null && <span className="text-muted-foreground">HTTP {item.httpStatus}</span>}
                {item.reason && <span className="text-destructive">{item.reason}</span>}
                {item.eventId && (
                  <Link href={`/events/${item.eventId}`} className="font-mono text-xs underline">
                    {item.eventId}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
