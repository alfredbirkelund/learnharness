import { handleLiveVoiceBridge } from "@/src/server";

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
	}
	const result = await handleLiveVoiceBridge(body, { signal: req.signal });
	return Response.json(result.body, { status: result.status });
}
