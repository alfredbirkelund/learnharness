import { mintLiveVoiceToken } from "@/src/server";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function POST(req: Request) {
	let body: Record<string, unknown> = {};
	try {
		const parsed = await req.json();
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			body = parsed as Record<string, unknown>;
		}
	} catch {
		return Response.json(
			{ ok: false, message: "Invalid JSON body." },
			{ status: 400, headers: NO_STORE_HEADERS },
		);
	}
	const result = await mintLiveVoiceToken({
		provider: typeof body.provider === "string" ? body.provider : undefined,
		model: typeof body.model === "string" ? body.model : undefined,
		voice: typeof body.voice === "string" ? body.voice : undefined,
	});
	return Response.json(result, { status: result.status, headers: NO_STORE_HEADERS });
}
