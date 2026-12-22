import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { requestIdFor } from "@/lib/http/request-id";
import { AUTH_COOKIE_KEY, verifySessionToken } from "@/lib/auth/session";
import { applySecurityHeaders } from "@/lib/security/headers";
import { isSessionRevokedLocally } from "@/lib/auth/session-revocation";

const PROTECTED_PREFIXES = [
  "/dashboard",
  "/console",
  "/settings",
  "/overview",
  "/app",
  "/wallet",
  "/policies",
  "/scenarios",
  "/activity",
  "/ops",
];

function isProtectedPath(pathname: string) {
  return PROTECTED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function hasValidSession(request: NextRequest) {
  const token = request.cookies.get(AUTH_COOKIE_KEY)?.value;
  if (!token) {
    return false;
  }
  const session = verifySessionToken(token);
  return Boolean(session && !isSessionRevokedLocally(session.sid));
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const authed = hasValidSession(request);

  if (pathname === "/login" && authed) {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  if (isProtectedPath(pathname) && !authed) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  const requestId = requestIdFor(request);
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set("x-request-id", requestId);
  const response = NextResponse.next({ request: { headers: forwardedHeaders } });

  // Share the exact same header writer as the auth/payment route handlers so
  // page and API responses never drift apart.
  return applySecurityHeaders(response, requestId);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.jpg).*)"],
};
