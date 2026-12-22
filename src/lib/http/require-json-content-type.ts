import type { NextRequest } from "next/server";

export function requireJsonContentType(request: NextRequest):
  | { ok: true }
  | { ok: false; error: string } {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return contentType === "application/json"
    ? { ok: true }
    : { ok: false, error: "Content-Type must be application/json." };
}
