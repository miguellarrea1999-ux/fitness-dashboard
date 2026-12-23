// Dashboard session check, close to the data.
// proxy.ts is only a first filter: any path its matcher misses (`/garmin.rsc`,
// `/rides/123.5`…) reached the page without a password. Every page and
// cookie-gated route calls one of these, so a matcher mistake no longer exposes data.
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { COOKIE_NAME, expectedToken, isValid } from "./session";

export async function hasDashboardSession(): Promise<boolean> {
  // Read the cookie first: it keeps every caller dynamic, so no page is prerendered with a fixed answer
  const cookie = (await cookies()).get(COOKIE_NAME)?.value;
  // No password configured: open in dev only, closed in production (same rule as proxy.ts)
  if (!expectedToken()) return process.env.NODE_ENV !== "production";
  return isValid(cookie);
}

/** Pages: sends anyone without a session to /login before any data is read. */
export async function requireSessionPage(): Promise<void> {
  if (!(await hasDashboardSession())) redirect("/login");
}

/** Route handlers: null when signed in, a 401 otherwise. */
export async function requireSessionRoute(): Promise<Response | null> {
  return (await hasDashboardSession()) ? null : new NextResponse("Unauthorized", { status: 401 });
}
