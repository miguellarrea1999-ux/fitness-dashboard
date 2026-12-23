import { requireSessionRoute } from "@/lib/requireSession";
import { NextResponse } from "next/server";
import { clearGarminTokens } from "@/lib/garminTokens";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const denied = await requireSessionRoute();
  if (denied) return denied;
  await clearGarminTokens();
  return NextResponse.redirect(new URL("/", req.url), 303);
}
