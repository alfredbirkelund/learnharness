import { NextResponse } from "next/server";
import { apiRequestRefusal, reloadAfterSyncPull } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function POST(request: Request): Promise<NextResponse> {
	const refusal = apiRequestRefusal(request);
	if (refusal) {
		return NextResponse.json({ error: refusal }, { status: 403, headers: NO_STORE });
	}

	let reason: string | undefined;
	let changedFiles: string[] | undefined;
	try {
		const text = await request.text();
		if (text.trim()) {
			const parsed: unknown = JSON.parse(text);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const record = parsed as Record<string, unknown>;
				if (typeof record.reason === "string" && record.reason.trim()) reason = record.reason.trim();
				if (Array.isArray(record.changedFiles)) {
					changedFiles = record.changedFiles.filter((item): item is string => typeof item === "string");
				}
			}
		}
	} catch {
		return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: NO_STORE });
	}

	const result = await reloadAfterSyncPull({ reason, changedFiles });
	if (!result.ok) {
		return NextResponse.json(
			{
				ok: false,
				error: result.error,
				incompatible: result.compatibility.incompatible,
				supported: result.compatibility.supported,
				found: result.compatibility.found,
			},
			{ status: result.status, headers: NO_STORE },
		);
	}

	return NextResponse.json(
		{
			ok: true,
			reloadedAt: result.reloadedAt,
			compatibility: result.compatibility,
		},
		{ status: 200, headers: NO_STORE },
	);
}
