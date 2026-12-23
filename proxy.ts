import { NextResponse, type NextRequest } from "next/server";
import { COOKIE_NAME, expectedToken, isValid } from "@/lib/session";

const PUBLIC_PATHS = [
  "/login",
  "/api/login",
  "/api/logout",
  "/api/mcp",
  "/api/health",
  "/api/strava",
  "/api/intervals",
  "/api/garmin/wellness",
  "/api/bitacora",       // protegida con BITACORA_TOKEN dentro de la ruta
  "/api/warm",
  "/auth/strava/callback",
  "/favicon.ico",
  "/icon.svg",
  "/.well-known",
  "/register",
  "/token",
  // Note: /authorize is intentionally cookie-gated. The user must be
  // authenticated to the dashboard before approving an OAuth client.
];

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/static") ||
    PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"))
  ) {
    return NextResponse.next();
  }

  // No password configured → fail closed in production, allow in dev to avoid lockout
  if (!expectedToken()) {
    if (process.env.NODE_ENV === "production") {
      return new NextResponse("DASHBOARD_PASSWORD not configured", { status: 500 });
    }
    return NextResponse.next();
  }

  const cookie = req.cookies.get(COOKIE_NAME)?.value;
  if (isValid(cookie)) return NextResponse.next();

  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.searchParams.set("next", pathname);
  return NextResponse.redirect(url);
}

export const config = {
  matcher: [
    /*
     * Everything except Next's own static files. Do not exclude paths with a dot:
     * `/garmin.rsc` and `/rides/123.5` are pages too, and skipping them left them
     * without the password check. Pages also check the session (lib/requireSession).
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
