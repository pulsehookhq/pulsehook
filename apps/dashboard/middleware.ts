import { NextResponse, type NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login", "/healthz"];

/**
 * Cheap presence check only: a request without a session cookie is sent to
 * /login (remembering where it was going). The cookie's authenticity
 * (AES-GCM seal) and the token's validity (the API itself) are verified
 * server-side on every data access; authorization is always the API's.
 */
export function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (PUBLIC_PATHS.some((p) => pathname.startsWith(p))) return NextResponse.next();
  if (!req.cookies.get("pulsehook_session")) {
    const login = new URL("/login", req.url);
    if (pathname !== "/") login.searchParams.set("next", `${pathname}${search}`);
    return NextResponse.redirect(login);
  }
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
