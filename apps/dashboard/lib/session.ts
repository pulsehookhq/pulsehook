import "server-only";
import { cookies } from "next/headers";
import { seal, unseal } from "./seal";

export const SESSION_COOKIE = "pulsehook_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

function sessionKey(): Buffer {
  const raw = process.env.DASHBOARD_SESSION_SECRET;
  const key = raw ? Buffer.from(raw, "base64") : Buffer.alloc(0);
  if (key.length !== 32) {
    // Fail closed: never fall back to a default key (spec §27).
    throw new Error("DASHBOARD_SESSION_SECRET must be a base64-encoded 32-byte key");
  }
  return key;
}

/**
 * Seals the bearer token the dashboard uses for the API (an operator key or
 * a customer API key). It lives only in this encrypted httpOnly cookie.
 */
export async function startSession(token: string): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, seal(token, sessionKey(), Date.now() + SESSION_TTL_MS), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export async function endSession(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

/** The bearer token, available only to server code. */
export async function sessionToken(): Promise<string | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? unseal(token, sessionKey()) : null;
}

/** Kept for existing callers: the token is an API key for operators. */
export const sessionApiKey = sessionToken;
