import { requireSessionRoute } from "@/lib/requireSession";
import { NextResponse } from "next/server";
import { clearSummaryCache } from "@/lib/health";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const denied = await requireSessionRoute();
  if (denied) return denied;
  await clearSummaryCache();
  return NextResponse.redirect(new URL("/", req.url), 303);
}
