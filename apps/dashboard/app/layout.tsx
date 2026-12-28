import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { Activity, LogOut } from "lucide-react";
import { currentPrincipal } from "@/lib/me";
import { logoutAction } from "./actions";
import "./globals.css";
import { PrincipalKind } from "@/lib/constants";

export const metadata: Metadata = { title: "PulseHook", description: "Webhook & event gateway" };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const signedIn = Boolean((await cookies()).get("pulsehook_session"));
  const me = signedIn ? await currentPrincipal() : null;
  return (
    <html lang="en">
      <body className="min-h-screen">
        <header className="border-b bg-background">
          <div className="mx-auto flex h-14 max-w-7xl items-center gap-4 px-4 sm:gap-6 sm:px-6">
            <Link href="/" className="flex items-center gap-2 font-semibold">
              <Activity className="h-5 w-5" /> PulseHook
            </Link>
            {signedIn && (
              <nav className="flex gap-4 text-sm text-muted-foreground">
                {me?.kind === PrincipalKind.Operator && (
                  <>
                    <Link href="/" className="hover:text-foreground">
                      Operator overview
                    </Link>
                    <Link href="/tenants" className="hover:text-foreground">
                      Tenants
                    </Link>
                    <Link href="/health" className="hover:text-foreground">
                      System health
                    </Link>
                  </>
                )}
                {me?.kind === PrincipalKind.ApiKey && (
                  <Link href={`/t/${me.organizationId}/events`} className="hover:text-foreground">
                    Events
                  </Link>
                )}
              </nav>
            )}
            {signedIn && (
              <form action={logoutAction} className="ml-auto flex items-center gap-3">
                <button className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
                  <LogOut className="h-4 w-4" /> Sign out
                </button>
              </form>
            )}
          </div>
        </header>
        <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6">{children}</main>
      </body>
    </html>
  );
}
