import { mintLiveVoiceToken } from "@/src/server";

export async function GET(req: Request) {
	const url = new URL(req.url);
	const result = await mintLiveVoiceToken({
		provider: url.searchParams.get("provider") ?? undefined,
		model: url.searchParams.get("model") ?? undefined,
		voice: url.searchParams.get("voice") ?? undefined,
	});
	return Response.json(result, { status: result.status });
}

export async function POST(req: Request) {
	let body: Record<string, unknown> = {};
	try {
		const parsed = await req.json();
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			body = parsed as Record<string, unknown>;
		}
	} catch {
		return Response.json({ ok: false, message: "Invalid JSON body." }, { status: 400 });
	}
	const result = await mintLiveVoiceToken({
		provider: typeof body.provider === "string" ? body.provider : undefined,
		model: typeof body.model === "string" ? body.model : undefined,
		voice: typeof body.voice === "string" ? body.voice : undefined,
	});
	return Response.json(result, { status: result.status });
}
