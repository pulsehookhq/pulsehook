"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { api, ApiError, apiBaseUrl, clientForwarding } from "@/lib/api";
import { endSession, startSession } from "@/lib/session";
import type { Source, Tenant } from "@/lib/types";
import { TenantStatus } from "@/lib/constants";

/**
 * Server Actions are the only mutation path. Next.js checks the Origin header
 * of every action request against the host (CSRF protection), and the
 * session cookie is SameSite=Strict — so a third-party page cannot drive
 * replays or target changes through an operator's browser.
 */

export interface ActionState {
  ok: boolean;
  message: string;
  /** A value shown exactly once (a signing secret). */
  secret?: string;
  secretLabel?: string;
}

function str(form: FormData, name: string): string {
  const v = form.get(name);
  return typeof v === "string" ? v.trim() : "";
}

function failure(err: unknown): ActionState {
  if (err instanceof ApiError) return { ok: false, message: `${err.code}: ${err.message}` };
  throw err;
}

/** Only same-site relative paths are followed after sign-in (no open redirect). */
function safeNext(value: string): string {
  return value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\") ? value : "/";
}

/** Sign-in with an operator key or a customer API key (phk_…), checked against the API before it is sealed into the session. */
export async function loginAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const key = str(form, "apiKey");
  if (!key) return { ok: false, message: "API key is required" };
  try {
    // Validate the key against the API before accepting it into a session.
    const res = await fetch(`${apiBaseUrl()}/api/v1/me`, {
      headers: { ...(await clientForwarding()), authorization: `Bearer ${key}` },
      cache: "no-store",
    });
    if (res.status === 401) return { ok: false, message: "Invalid API key" };
    if (!res.ok) return { ok: false, message: `API unavailable (HTTP ${res.status})` };
  } catch {
    return { ok: false, message: "PulseHook API is unreachable" };
  }
  await startSession(key);
  redirect(safeNext(str(form, "next") || "/"));
}

export async function logoutAction(): Promise<void> {
  await endSession();
  redirect("/login");
}

export async function createTenantAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  try {
    const tenant = await api<Tenant>("/tenants", { method: "POST", body: { name: str(form, "name") } });
    revalidatePath("/tenants");
    return { ok: true, message: `Created tenant ${tenant.name}` };
  } catch (err) {
    return failure(err);
  }
}

export async function setTenantStatusAction(
  tenantId: string,
  status: typeof TenantStatus.Active | typeof TenantStatus.Suspended,
): Promise<void> {
  await api(`/tenants/${encodeURIComponent(tenantId)}`, { method: "PATCH", body: { status } });
  revalidatePath("/tenants");
}

export async function createSourceAction(tenantId: string, _prev: ActionState, form: FormData): Promise<ActionState> {
  try {
    const source = await api<Source & { signingSecret?: string }>(`/tenants/${encodeURIComponent(tenantId)}/sources`, {
      method: "POST",
      body: { provider: str(form, "provider"), name: str(form, "name") },
    });
    revalidatePath(`/t/${tenantId}/sources`);
    // Returned to this one client render only; never put in a URL or stored.
    return { ok: true, message: `Created source ${source.name} (${source.id})`, secret: source.signingSecret };
  } catch (err) {
    return failure(err);
  }
}

export async function createTargetAction(tenantId: string, _prev: ActionState, form: FormData): Promise<ActionState> {
  const headerName = str(form, "headerName");
  const headerValue = str(form, "headerValue");
  try {
    await api(`/tenants/${encodeURIComponent(tenantId)}/targets`, {
      method: "POST",
      body: {
        name: str(form, "name"),
        destinationUrl: str(form, "destinationUrl"),
        timeoutMs: Number(str(form, "timeoutMs") || 15000),
        ...(headerName && headerValue ? { headers: { [headerName]: headerValue } } : {}),
      },
    });
    revalidatePath(`/t/${tenantId}/targets`);
    return { ok: true, message: "Target created" };
  } catch (err) {
    return failure(err);
  }
}

export async function setTargetActiveAction(tenantId: string, targetId: string, active: boolean): Promise<void> {
  await api(`/targets/${encodeURIComponent(targetId)}`, { method: "PATCH", body: { active } });
  revalidatePath(`/t/${tenantId}/targets`);
}

export async function deleteTargetAction(tenantId: string, targetId: string): Promise<void> {
  await api(`/targets/${encodeURIComponent(targetId)}`, { method: "DELETE" });
  revalidatePath(`/t/${tenantId}/targets`);
}

export async function replayEventAction(eventId: string, _prev: ActionState, form: FormData): Promise<ActionState> {
  try {
    const res = await api<{ replayId: string }>(`/events/${encodeURIComponent(eventId)}/replay`, {
      method: "POST",
      body: { targetId: str(form, "targetId") },
    });
    revalidatePath(`/events/${eventId}`);
    return { ok: true, message: `Replay queued (${res.replayId})` };
  } catch (err) {
    return failure(err);
  }
}

export async function replayDeadLetterAction(tenantId: string, deadLetterId: string): Promise<void> {
  await api(`/dlq/${encodeURIComponent(deadLetterId)}/replay`, { method: "POST" });
  revalidatePath(`/t/${tenantId}/dlq`);
}
