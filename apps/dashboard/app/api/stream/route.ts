import { apiBaseUrl } from "@/lib/api";
import { forwardedFor } from "@/lib/forwarded";
import { sessionApiKey } from "@/lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Same-origin SSE proxy. Exchanges the session's API key for a single-use
 * stream ticket server-side, then pipes the API's event stream through. The
 * browser sees neither the key nor the ticket.
 */
export async function GET(req: Request): Promise<Response> {
  const key = await sessionApiKey();
  if (!key) return new Response("Unauthorized", { status: 401 });

  const ticketRes = await fetch(`${apiBaseUrl()}/api/v1/stream/ticket`, {
    method: "POST",
    headers: { ...forwardedFor(req.headers), authorization: `Bearer ${key}` },
    cache: "no-store",
  });
  if (!ticketRes.ok) return new Response("Unable to open stream", { status: ticketRes.status });
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const upstream = await fetch(`${apiBaseUrl()}/api/v1/stream?ticket=${encodeURIComponent(ticket)}`, {
    cache: "no-store",
    signal: req.signal,
  });
  if (!upstream.ok || !upstream.body) return new Response("Unable to open stream", { status: 502 });

  return new Response(upstream.body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
