import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { forwardedFor } from "./forwarded";
import { sessionToken } from "./session";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The browser's forwarded address chain, when this runs inside a request. */
export async function clientForwarding(): Promise<Record<string, string>> {
  try {
    return forwardedFor(await headers());
  } catch {
    return {};
  }
}

export function apiBaseUrl(): string {
  const url = process.env.PULSEHOOK_API_URL;
  if (!url) throw new Error("PULSEHOOK_API_URL is not configured");
  return url.replace(/\/$/, "");
}

/**
 * Server-side client for the PulseHook management API. The bearer token
 * comes from the sealed session cookie and is attached here, on the server;
 * the browser never holds it. Authorization is the API's: this client only
 * forwards what the signed-in principal may do.
 */
export async function api<T>(path: string, init: { method?: string; body?: unknown; key?: string } = {}): Promise<T> {
  const key = init.key ?? (await sessionToken());
  if (!key) redirect("/login");
  const res = await fetch(`${apiBaseUrl()}/api/v1${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(await clientForwarding()),
      authorization: `Bearer ${key}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  if (res.status === 401 && !init.key) redirect("/login");
  if (res.status === 204) return undefined as T;
  const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } } & T;
  if (!res.ok) {
    throw new ApiError(res.status, json.error?.code ?? `HTTP_${res.status}`, json.error?.message ?? res.statusText);
  }
  return json;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; code: string; message: string };

/** Like api(), but a 402/403/404 becomes a value the page can render instead of an error page. */
export async function apiResult<T>(path: string): Promise<ApiResult<T>> {
  try {
    return { ok: true, data: await api<T>(path) };
  } catch (err) {
    if (err instanceof ApiError && [402, 403, 404, 409].includes(err.status)) {
      return { ok: false, status: err.status, code: err.code, message: err.message };
    }
    throw err;
  }
}
