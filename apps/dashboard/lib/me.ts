import "server-only";
import { cache } from "react";
import { api } from "./api";
import { sessionToken } from "./session";
import type { Me } from "./types";

/** The signed-in principal, fetched once per request (layouts and pages share it). */
export const currentPrincipal = cache(async (): Promise<Me | null> => {
  const token = await sessionToken().catch(() => null);
  if (!token) return null;
  try {
    return await api<Me>("/me");
  } catch {
    return null;
  }
});
