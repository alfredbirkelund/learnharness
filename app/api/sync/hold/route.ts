import { NextResponse } from "next/server";
import {
	acquireSyncHold,
	apiRequestRefusal,
	getSyncHold,
	getSyncHoldStatus,
	releaseSyncHold,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" } as const;

function refuseIfUnauthorized(request: Request): NextResponse | null {
	const refusal = apiRequestRefusal(request);
	if (!refusal) return null;
	return NextResponse.json({ error: refusal }, { status: 403, headers: NO_STORE });
}

export function GET(request: Request): NextResponse {
	const denied = refuseIfUnauthorized(request);
	if (denied) return denied;
	return NextResponse.json(getSyncHoldStatus(), { status: 200, headers: NO_STORE });
}

export async function POST(request: Request): Promise<NextResponse> {
	const denied = refuseIfUnauthorized(request);
	if (denied) return denied;

	let body: Record<string, unknown>;
	try {
		const parsed: unknown = await request.json();
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return NextResponse.json({ error: "Expected a JSON object" }, { status: 400, headers: NO_STORE });
		}
		body = parsed as Record<string, unknown>;
	} catch {
		return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: NO_STORE });
	}

	const action = body.action;
	if (action === "acquire") {
		const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "Sync in progress";
		const owner = typeof body.owner === "string" && body.owner.trim() ? body.owner.trim() : "sync";
		const waitMs = typeof body.waitMs === "number" && Number.isFinite(body.waitMs) && body.waitMs >= 0 ? Math.min(body.waitMs, 60_000) : 0;
		const result = await acquireSyncHold({ reason, owner, waitMs });
		if (!result.ok) {
			return NextResponse.json(
				{ ok: false, busy: true, activeWork: result.activeWork, ...(result.heldBy ? { heldBy: result.heldBy } : {}) },
				{ status: 409, headers: NO_STORE },
			);
		}
		return NextResponse.json(
			{
				ok: true,
				token: result.token,
				hold: { owner: result.hold.owner, reason: result.hold.reason, acquiredAt: result.hold.acquiredAt },
			},
			{ status: 200, headers: NO_STORE },
		);
	}

	if (action === "release") {
		if (typeof body.token === "string" && body.token.trim()) {
			const released = releaseSyncHold(body.token);
			return NextResponse.json({ ok: released, released }, { status: released ? 200 : 404, headers: NO_STORE });
		}
		if (body.force === true && typeof body.owner === "string" && body.owner.trim()) {
			const active = getSyncHold();
			if (!active) {
				return NextResponse.json({ ok: false, released: false, error: "No active sync hold" }, { status: 404, headers: NO_STORE });
			}
			if (active.owner !== body.owner.trim()) {
				return NextResponse.json({ ok: false, released: false, error: "Only the active hold owner may force-release" }, { status: 403, headers: NO_STORE });
			}
			const released = releaseSyncHold(active.token);
			return NextResponse.json({ ok: released, released }, { status: released ? 200 : 404, headers: NO_STORE });
		}
		return NextResponse.json({ error: "token is required to release a hold" }, { status: 400, headers: NO_STORE });
	}

	return NextResponse.json(
		{ error: "Unsupported action; expected 'acquire' or 'release'" },
		{ status: 400, headers: NO_STORE },
	);
}
