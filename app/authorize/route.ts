import { requireSessionRoute } from "@/lib/requireSession";
import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { saveAuthCode, CODE_TTL } from "@/lib/oauth";

export const runtime = "nodejs";

// The code goes to whoever is in redirect_uri and approval is automatic, so only
// Claude's own callback (web) and this computer (Claude Desktop / Code) may receive it.
function isAllowedRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:" && (u.host === "claude.ai" || u.host === "claude.com")) {
      return u.pathname === "/api/mcp/auth_callback";
    }
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

// /authorize is gated by proxy.ts dashboard cookie.
// If user reaches here, they're authenticated. Auto-approve and redirect.
export async function GET(req: Request) {
  const denied = await requireSessionRoute();
  if (denied) return denied;
  const url = new URL(req.url);
  const params = url.searchParams;

  const response_type = params.get("response_type");
  const client_id = params.get("client_id") ?? "";
  const redirect_uri = params.get("redirect_uri") ?? "";
  const code_challenge = params.get("code_challenge") ?? "";
  const code_challenge_method = params.get("code_challenge_method") ?? "";
  const state = params.get("state") ?? "";

  if (response_type !== "code") {
    return new NextResponse("unsupported_response_type", { status: 400 });
  }
  if (!redirect_uri) {
    return new NextResponse("missing redirect_uri", { status: 400 });
  }
  if (!isAllowedRedirect(redirect_uri)) {
    return new NextResponse("redirect_uri not allowed", { status: 400 });
  }
  if (!code_challenge || code_challenge_method !== "S256") {
    return new NextResponse("PKCE S256 required", { status: 400 });
  }

  const code = randomBytes(32).toString("hex");
  await saveAuthCode(code, {
    code_challenge,
    code_challenge_method,
    client_id,
    redirect_uri,
    expires_at: Math.floor(Date.now() / 1000) + CODE_TTL,
  });

  const back = new URL(redirect_uri);
  back.searchParams.set("code", code);
  if (state) back.searchParams.set("state", state);
  return NextResponse.redirect(back, 303);
}
