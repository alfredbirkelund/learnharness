import { NextResponse, type NextRequest } from "next/server";
import { apiRequestRefusal } from "./src/server/desktop-access.ts";
import { getSyncHold, SyncHoldError } from "./src/core/sync-hold.ts";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function syncHoldRefusal(request: NextRequest): NextResponse | null {
	if (READ_METHODS.has(request.method.toUpperCase())) return null;
	const hold = getSyncHold();
	if (!hold) return null;
	const pathname = new URL(request.url).pathname;
	// Always allow sync control endpoints and the active hold owner's own plugin RPC calls.
	if (pathname === "/api/sync/hold" || pathname === "/api/sync/reload") return null;
	if (pathname === `/api/plugins/${encodeURIComponent(hold.owner)}/call`) return null;
	const err = new SyncHoldError(hold);
	return NextResponse.json(
		{ error: err.message, code: err.code, hold: err.hold },
		{ status: err.status, headers: { "Cache-Control": "no-store" } },
	);
}

/** Protects API methods, including SSE and spending/settings routes. The one
 * streamed document route enforces the identical all-method request policy
 * inside its handler, avoiding Next's silently truncated Proxy body clone.
 * No public callback or worker bypass: legitimate self-HTTP still needs the capability. */
export function proxy(request: NextRequest) {
	const refusal = apiRequestRefusal(request);
	if (refusal) {
		return NextResponse.json(
			{ error: refusal },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	const holdDenied = syncHoldRefusal(request);
	if (holdDenied) return holdDenied;
	return NextResponse.next();
}

export const config = {
	// Keep /api itself covered; exempt only the exact streamed endpoint, not
	// the documents subtree or other plugin routes. Must remain static literals.
	matcher: ["/api", "/api/((?!plugins/[^/]+/documents/markdown/?$).*)"],
};
