/**
 * Server-side Live Voice services:
 *   1. Ephemeral BYOK token minting (Gemini Live auth_tokens + OpenAI Realtime sessions)
 *      mirroring app/api/stt/token/route.ts so raw server API keys never reach the renderer.
 *   2. Canonical state bridge for NON_BLOCKING Live Voice tools:
 *      - `digest`: strictly anti-leak session state digest + system instructions
 *      - `ask_reasoning_tutor`: dispatches through LearnHarness's canonical turn handler
 *      - `request_visual`: enqueues demo/visual job + broadcasts SSE notification
 *      - `read_source_page`: enforces file-access policy and enqueues PDF read job
 *      - `log_voice_exchange`: atomically appends neutral voice markers to ChatRecord
 */

import * as fs from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import { emit, subscribe } from "../core/events.ts";
import {
	buildLiveVoiceSystemInstruction,
	buildSafeLiveStateDigest,
	newLiveVoiceExchangeMarker,
	type LiveVoiceProvider,
	type SafeLiveStateDigest,
} from "../core/live-voice.ts";
import type { ChatInput } from "../core/input-events.ts";
import {
	failedOutputCallIds,
	hasUnresolvedQuestion,
	newMessageId,
	userFacingTextOf,
	type LhMessage,
} from "../core/native-messages.ts";
import type { ChatStore, JobStore } from "../core/ports.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { handleChatInput, startBackgroundJob } from "./chat-handler.ts";
import { keyValue } from "./keys.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { runningTurn, turnFailure } from "./turn-runs.ts";

const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-preview-12-2025";
const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-realtime";
const DEFAULT_OPENAI_VOICE = "verse";
const MAX_FRAME_BASE64_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const DEFAULT_TURN_SETTLE_TIMEOUT_MS = 90_000;

export function isGaRealtimeModel(model: string): boolean {
	return /^gpt-realtime(?:$|-)/i.test(model.trim());
}

function scrubSecret(text: string, secret: string): string {
	if (!secret) return text;
	return text.split(secret).join("[redacted]");
}

export interface LiveVoiceTokenRequest {
	provider?: string;
	model?: string;
	voice?: string;
}

export interface LiveVoiceTokenDeps {
	getKey?: (id: string) => string | undefined;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

export type LiveVoiceTokenResult =
	| {
		ok: true;
		status: 200;
		provider: LiveVoiceProvider;
		token: string;
		expiresAt: string | number | null;
		model: string;
		voice?: string;
	}
	| {
		ok: false;
		status: 400 | 502 | 503;
		message: string;
	};

/** Mint a short-lived ephemeral token for Gemini Live or OpenAI Realtime using server BYOK keys. */
export async function mintLiveVoiceToken(
	req: LiveVoiceTokenRequest = {},
	deps: LiveVoiceTokenDeps = {},
): Promise<LiveVoiceTokenResult> {
	const rawProvider = typeof req.provider === "string" ? req.provider.trim().toLowerCase() : "gemini";
	if (rawProvider !== "gemini" && rawProvider !== "openai") {
		return { ok: false, status: 400, message: `Unsupported live-voice provider "${rawProvider}". Expected "gemini" or "openai".` };
	}
	const provider: LiveVoiceProvider = rawProvider;
	const readKey = deps.getKey ?? keyValue;
	const doFetch = deps.fetchImpl ?? fetch;
	const now = deps.now ?? (() => Date.now());

	if (provider === "openai") {
		const key = readKey("OPENAI_API_KEY");
		if (!key) {
			return {
				ok: false,
				status: 503,
				message: "No OPENAI_API_KEY — add it in Settings → Providers → OpenAI (auth.json) or .env.local (dev).",
			};
		}
		const model = typeof req.model === "string" && req.model.trim() ? req.model.trim().slice(0, 128) : DEFAULT_OPENAI_REALTIME_MODEL;
		const voice = typeof req.voice === "string" && req.voice.trim() ? req.voice.trim().slice(0, 64) : DEFAULT_OPENAI_VOICE;
		const isGa = isGaRealtimeModel(model);
		const endpoint = isGa
			? "https://api.openai.com/v1/realtime/client_secrets"
			: "https://api.openai.com/v1/realtime/sessions";
		const headers: Record<string, string> = {
			Authorization: `Bearer ${key}`,
			"Content-Type": "application/json",
			...(isGa ? {} : { "OpenAI-Beta": "realtime=v1" }),
		};
		const body = isGa
			? { session: { type: "realtime", model, audio: { output: { voice } } } }
			: { model, voice };
		try {
			const res = await doFetch(endpoint, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
			});
			if (!res.ok) {
				const detail = scrubSecret((await res.text()).slice(0, 200), key);
				if (res.status === 401 || res.status === 403) {
					return {
						ok: false,
						status: 502,
						message: `OpenAI Realtime rejected authentication (${res.status}): check OPENAI_API_KEY in Settings → Providers.`,
					};
				}
				return {
					ok: false,
					status: 502,
					message: `OpenAI Realtime session mint failed (${res.status}): ${detail || "upstream error"}`,
				};
			}
			const data = (await res.json()) as {
				value?: string;
				expires_at?: number;
				client_secret?: { value?: string; expires_at?: number };
			};
			const token = isGa
				? (data?.value ?? data?.client_secret?.value)
				: (data?.client_secret?.value ?? data?.value);
			const expiresAt = isGa
				? (data?.expires_at ?? data?.client_secret?.expires_at ?? null)
				: (data?.client_secret?.expires_at ?? data?.expires_at ?? null);
			if (typeof token !== "string" || !token) {
				return { ok: false, status: 502, message: "OpenAI Realtime session response contained no client_secret." };
			}
			return {
				ok: true,
				status: 200,
				provider: "openai",
				token,
				expiresAt,
				model,
				voice,
			};
		} catch {
			return { ok: false, status: 502, message: "OpenAI Realtime API unreachable." };
		}
	}

	// Primary provider: Gemini Live ephemeral auth token.
	const key = readKey("GEMINI_API_KEY");
	if (!key) {
		return {
			ok: false,
			status: 503,
			message: "No GEMINI_API_KEY — add it in Settings → Providers → Google (auth.json) or .env.local (dev).",
		};
	}
	const model = typeof req.model === "string" && req.model.trim() ? req.model.trim().slice(0, 160) : DEFAULT_GEMINI_LIVE_MODEL;
	const expireTime = new Date(now() + 30 * 60_000).toISOString();
	const newSessionExpireTime = new Date(now() + 2 * 60_000).toISOString();
	try {
		const res = await doFetch("https://generativelanguage.googleapis.com/v1alpha/auth_tokens", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-goog-api-key": key,
			},
			body: JSON.stringify({
				uses: 1,
				expireTime,
				newSessionExpireTime,
				liveConnectConstraints: {
					model,
				},
			}),
		});
		if (!res.ok) {
			const detail = scrubSecret((await res.text()).slice(0, 200), key);
			if (res.status === 401 || res.status === 403) {
				return {
					ok: false,
					status: 502,
					message: `Gemini Live rejected authentication (${res.status}): check GEMINI_API_KEY in Settings → Providers.`,
				};
			}
			return {
				ok: false,
				status: 502,
				message: `Gemini Live token mint failed (${res.status}): ${detail || "upstream error"}`,
			};
		}
		const data = (await res.json()) as { name?: string; expireTime?: string };
		if (typeof data?.name !== "string" || !data.name) {
			return { ok: false, status: 502, message: "Gemini Live auth_tokens response contained no token name." };
		}
		return {
			ok: true,
			status: 200,
			provider: "gemini",
			token: data.name,
			expiresAt: data.expireTime ?? expireTime,
			model,
		};
	} catch {
		return { ok: false, status: 502, message: "Gemini Live API unreachable." };
	}
}

// ─── Canonical Live Voice Bridge ─────────────────────────────────────────────

export interface LiveVoiceBridgeDeps {
	chatStore?: Pick<ChatStore, "getChat" | "saveMessages">;
	jobStore?: Pick<JobStore, "createJob">;
	isTurnRunning?: (chatId: string) => boolean;
	getRunningTurn?: (chatId: string) => unknown;
	getTurnFailure?: (chatId: string) => string | undefined;
	runTurn?: (chatId: string, input: ChatInput) => Promise<Response>;
	runJob?: (jobId: string, input?: unknown) => Promise<void> | void;
	resolvePath?: (rawPath: string) => string;
	fileExists?: (absolutePath: string) => boolean;
	emitEvent?: typeof emit;
	subscribeEvents?: typeof subscribe;
	turnSettleTimeoutMs?: number;
	signal?: AbortSignal;
}

export interface LiveVoiceBridgeResult {
	status: number;
	body: Record<string, unknown>;
}

/** Condense a markdown/LaTeX tutor reply into a natural 2–3 sentence spoken cue. */
export function distillSpokenCue(text: string, maxChars = 360): string {
	const stripped = text
		.replace(/```[\s\S]*?```/g, " [code snippet shown in main window] ")
		.replace(/\$\$[\s\S]*?\$\$/g, " [formula shown in main window] ")
		.replace(/[#>*_`]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!stripped) return "I updated the main lesson window — take a look and tell me what you notice.";
	const sentences = stripped.match(/[^.!?]+[.!?]+(?:\s|$)/g);
	if (sentences && sentences.length > 0) {
		const picked = sentences.slice(0, 3).join(" ").trim();
		if (picked.length <= maxChars) return picked;
	}
	if (stripped.length <= maxChars) return stripped;
	return `${stripped.slice(0, maxChars - 1).trimEnd()}…`;
}

function parseOptionalScreenFrame(raw: unknown): ImageContent[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("screenFrame must be an object with base64 data.");
	}
	const frame = raw as { data?: unknown; mimeType?: unknown };
	if (typeof frame.data !== "string" || !frame.data.trim()) {
		throw new Error("screenFrame.data must be a non-empty base64 string.");
	}
	const cleaned = frame.data.replace(/^data:image\/(?:jpeg|png);base64,/i, "").trim();
	if (cleaned.length > MAX_FRAME_BASE64_BYTES) {
		throw new Error("screenFrame exceeds 2 MiB limit.");
	}
	const mimeType = frame.mimeType === "image/png" ? "image/png" : "image/jpeg";
	return [{ type: "image", data: cleaned, mimeType }];
}

type NewAssistantCueResult =
	| { ok: true; spokenCue: string }
	| { ok: false; status: number; reason?: string; error: string; spokenCue: string };

function extractNewAssistantCue(
	messages: readonly LhMessage[],
	preMessageIds: ReadonlySet<string>,
	failureNotice?: string,
): NewAssistantCueResult {
	const failed = failedOutputCallIds(messages);
	let sawNewAssistant = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		if (preMessageIds.has(msg.id)) continue;
		if (msg.role !== "assistant") continue;
		sawNewAssistant = true;
		if (msg.stopReason === "error") {
			return {
				ok: false,
				status: 502,
				reason: "turn-error",
				error: msg.errorMessage || failureNotice || "Reasoning tutor turn failed.",
				spokenCue: "The reasoning tutor hit an error — check the main window.",
			};
		}
		if (msg.stopReason === "aborted") {
			return {
				ok: false,
				status: 499,
				reason: "aborted",
				error: "Reasoning tutor turn was aborted.",
				spokenCue: "That reasoning turn was stopped in the main window.",
			};
		}
		const text = userFacingTextOf(msg.content, failed).join(" ").trim();
		if (text) return { ok: true, spokenCue: distillSpokenCue(text) };
		return {
			ok: true,
			spokenCue: "I've updated the lesson view — check the main window and let me know what you think.",
		};
	}
	if (failureNotice) {
		return {
			ok: false,
			status: 502,
			reason: "turn-error",
			error: failureNotice,
			spokenCue: "The reasoning tutor hit an error — check the main window.",
		};
	}
	if (!sawNewAssistant) {
		return {
			ok: false,
			status: 502,
			reason: "no-reply",
			error: "Reasoning tutor settled without producing a new assistant reply.",
			spokenCue: "The reasoning tutor didn't produce a new reply — check the main window.",
		};
	}
	return {
		ok: true,
		spokenCue: "I've updated the lesson view — check the main window and let me know what you think.",
	};
}

function waitForTurnSettlement(
	settledPromise: Promise<void>,
	isSettled: () => boolean,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<"settled" | "timeout" | "aborted"> {
	if (isSettled()) return Promise.resolve("settled");
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise<"settled" | "timeout" | "aborted">((resolve) => {
		let done = false;
		const finish = (outcome: "settled" | "timeout" | "aborted") => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(outcome);
		};
		const onAbort = () => finish("aborted");
		const timer = setTimeout(() => finish("timeout"), Math.max(10, timeoutMs));
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
		void settledPromise.then(() => finish("settled"));
	});
}

/** Canonical server handler for POST /api/live-voice/bridge. */
export async function handleLiveVoiceBridge(
	rawBody: unknown,
	deps: LiveVoiceBridgeDeps = {},
): Promise<LiveVoiceBridgeResult> {
	if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
		return { status: 400, body: { ok: false, error: "Request body must be a JSON object." } };
	}
	const body = rawBody as Record<string, unknown>;
	const action = typeof body.action === "string" ? body.action.trim() : "";
	const chatId = typeof body.chatId === "string" ? body.chatId.trim() : "";
	if (!action) {
		return { status: 400, body: { ok: false, error: "Missing bridge action." } };
	}
	if (!chatId) {
		return { status: 400, body: { ok: false, error: "Missing chatId." } };
	}

	const chatStore = deps.chatStore ?? stores.chatStore;
	const jobStore = deps.jobStore ?? stores.jobStore;
	const turnBusy = deps.isTurnRunning ?? isTurnRunning;
	const getRunningTurn = deps.getRunningTurn ?? runningTurn;
	const getTurnFailure = deps.getTurnFailure ?? turnFailure;
	const runTurn = deps.runTurn ?? ((id: string, input: ChatInput) => handleChatInput(id, input));
	const runJob = deps.runJob ?? ((jobId: string, input?: unknown) => startBackgroundJob(jobId, input as never));
	const resolvePath = deps.resolvePath ?? resolveSourcePath;
	const fileExists = deps.fileExists ?? ((p: string) => {
		try { return fs.statSync(p).isFile(); } catch { return false; }
	});
	const emitEvent = deps.emitEvent ?? emit;
	const subscribeEvents = deps.subscribeEvents ?? subscribe;
	const settleTimeoutMs =
		typeof deps.turnSettleTimeoutMs === "number" && Number.isFinite(deps.turnSettleTimeoutMs) && deps.turnSettleTimeoutMs > 0
			? deps.turnSettleTimeoutMs
			: DEFAULT_TURN_SETTLE_TIMEOUT_MS;

	const chat = chatStore.getChat(chatId);
	if (!chat) {
		return { status: 404, body: { ok: false, error: `Unknown chat: ${chatId}` } };
	}

	const digestOptions = {
		domainProfile: typeof body.domainProfile === "string" ? body.domainProfile : undefined,
		targetDepth: typeof body.targetDepth === "string" ? body.targetDepth : undefined,
		maxTurns: typeof body.maxTurns === "number" && Number.isInteger(body.maxTurns) ? Math.max(1, Math.min(8, body.maxTurns)) : 4,
	};

	if (action === "digest") {
		const digest: SafeLiveStateDigest = buildSafeLiveStateDigest(chat, digestOptions);
		const systemInstruction = buildLiveVoiceSystemInstruction(digest, {
			wakePhrase: typeof body.wakePhrase === "string" ? body.wakePhrase : undefined,
			screenSourceLabel: typeof body.screenSourceLabel === "string" ? body.screenSourceLabel : null,
		});
		return {
			status: 200,
			body: { ok: true, action, digest, systemInstruction },
		};
	}

	if (action === "ask_reasoning_tutor") {
		const utterance = typeof body.learnerUtterance === "string" ? body.learnerUtterance.trim() : "";
		if (!utterance) {
			return { status: 400, body: { ok: false, error: "learnerUtterance must be a non-empty string." } };
		}
		if (utterance.length > 4000) {
			return { status: 400, body: { ok: false, error: "learnerUtterance exceeds 4000 characters." } };
		}
		let images: ImageContent[] | undefined;
		try {
			images = parseOptionalScreenFrame(body.screenFrame);
		} catch (err) {
			return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : "Invalid screenFrame." } };
		}

		if (turnBusy(chatId)) {
			return {
				status: 409,
				body: {
					ok: false,
					busy: true,
					error: "A turn is already running in this session.",
					spokenCue: "Hold on a moment — I'm still finishing the previous step in the main window.",
				},
			};
		}

		// Never send `{ type: "text" }` while a quiz/question is dangling: that would
		// synthesize INTERRUPTED_TEXT and corrupt the active question in the main window.
		if (hasUnresolvedQuestion(chat.messages)) {
			const digest = buildSafeLiveStateDigest(chat, digestOptions);
			return {
				status: 409,
				body: {
					ok: false,
					reason: "question-pending",
					error: "A question is currently pending in this session. Answer or dismiss it in the main window before starting a new reasoning turn.",
					spokenCue: "There's an active question waiting in the main window — talk through your thinking with me here, then submit your answer in the lesson dock.",
					digest,
				},
			};
		}

		const input: ChatInput = {
			type: "text",
			text: utterance,
			...(images ? { images } : {}),
		};

		if (body.dryRun === true) {
			const digest = buildSafeLiveStateDigest(chat, digestOptions);
			return {
				status: 200,
				body: {
					ok: true,
					action,
					mode: "handoff",
					chatId,
					input,
					digest,
					spokenCue: "I've packaged your question for the reasoning tutor.",
				},
			};
		}

		const preMessageIds = new Set(chat.messages.map((m) => m.id));
		let settled = false;
		let resolveSettled: (() => void) | null = null;
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		const unsubscribe = subscribeEvents((event) => {
			if (event.type === "turn-settled" && event.chatId === chatId) {
				settled = true;
				resolveSettled?.();
			}
		});

		try {
			const res = await runTurn(chatId, input);
			if (res.status === 503) {
				let reason = "Reasoning model is not configured.";
				try {
					const errJson = (await res.json()) as { error?: string };
					if (typeof errJson?.error === "string" && errJson.error.trim()) reason = errJson.error;
				} catch {
					/* keep default */
				}
				const digest = buildSafeLiveStateDigest(chat, digestOptions);
				return {
					status: 200,
					body: {
						ok: true,
						action,
						mode: "handoff",
						chatId,
						input,
						reason,
						digest,
						spokenCue: "No reasoning model is active right now, so I'll guide you directly from the session context.",
					},
				};
			}
			if (!res.ok) {
				let message = `Reasoning tutor returned HTTP ${res.status}`;
				try {
					const errJson = (await res.json()) as { error?: string };
					if (typeof errJson?.error === "string" && errJson.error.trim()) message = errJson.error;
				} catch {
					/* keep default */
				}
				return { status: res.status, body: { ok: false, error: message } };
			}

			await res.arrayBuffer().catch(() => undefined);

			// handleChatInput returns immediately once the background turn starts.
			// Wait for live turn settlement before reading the newly persisted assistant reply
			// (synchronous test runTurn stubs that leave turnBusy false proceed immediately).
			if (!settled && (turnBusy(chatId) || getRunningTurn(chatId) !== undefined)) {
				const outcome = await waitForTurnSettlement(
					settledPromise,
					() => settled || (!turnBusy(chatId) && getRunningTurn(chatId) === undefined),
					settleTimeoutMs,
					deps.signal,
				);
				if (outcome === "aborted") {
					return {
						status: 499,
						body: {
							ok: false,
							reason: "aborted",
							error: "Request aborted while waiting for reasoning tutor.",
							spokenCue: "Stopped waiting for the main tutor.",
						},
					};
				}
				if (outcome === "timeout" && !settled && (turnBusy(chatId) || getRunningTurn(chatId) !== undefined)) {
					return {
						status: 504,
						body: {
							ok: false,
							reason: "turn-timeout",
							error: "Reasoning tutor turn did not settle within timeout.",
							spokenCue: "The main tutor is still thinking — check the main window in a moment.",
						},
					};
				}
			}

			const updated = chatStore.getChat(chatId) ?? chat;
			const reply = extractNewAssistantCue(updated.messages, preMessageIds, getTurnFailure(chatId));
			const digest = buildSafeLiveStateDigest(updated, digestOptions);
			if (!reply.ok) {
				return {
					status: reply.status,
					body: {
						ok: false,
						action,
						reason: reply.reason,
						error: reply.error,
						spokenCue: reply.spokenCue,
						digest,
					},
				};
			}
			return {
				status: 200,
				body: {
					ok: true,
					action,
					mode: "dispatched",
					chatId,
					spokenCue: reply.spokenCue,
					digest,
				},
			};
		} finally {
			unsubscribe();
		}
	}

	if (action === "request_visual") {
		const kind = body.kind === "visual" ? "visual" : body.kind === "demo" ? "demo" : null;
		const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
		if (!kind) {
			return { status: 400, body: { ok: false, error: 'request_visual requires kind "demo" or "visual".' } };
		}
		if (!prompt) {
			return { status: 400, body: { ok: false, error: "request_visual requires a non-empty prompt." } };
		}
		const title =
			typeof body.title === "string" && body.title.trim()
				? body.title.trim().slice(0, 140)
				: kind === "demo"
					? "Interactive Live Voice Demo"
					: "Live Voice Diagram";
		const toolCallId = `lv_${kind}_${newMessageId()}`;
		const input = kind === "demo" ? { title, brief: prompt } : { brief: prompt };
		const job = jobStore.createJob({
			kind,
			chatId,
			toolCallId,
			input,
			activity: kind === "demo" ? `building demo: ${title}` : "building visual figure",
		});
		void Promise.resolve(runJob(job.id, input)).catch(() => undefined);
		emitEvent("plugin-message", {
			pluginId: "learnharness-live-voice",
			topic: "visual-requested",
			data: { chatId, jobId: job.id, kind, title, at: Date.now() },
		});
		return {
			status: 200,
			body: {
				ok: true,
				action,
				jobId: job.id,
				kind,
				title,
				status: job.status,
				spokenCue: kind === "demo"
					? `I'm building the interactive "${title}" demo in the main window — I'll ping the HUD as soon as it's verified.`
					: "I'm generating that diagram in the main window and will notify the HUD when it's ready.",
			},
		};
	}

	if (action === "read_source_page") {
		const rawPath = typeof body.path === "string" ? body.path.trim() : "";
		const query = typeof body.query === "string" ? body.query.trim() : "";
		if (!rawPath || !query) {
			return { status: 400, body: { ok: false, error: "read_source_page requires non-empty path and query." } };
		}
		let resolvedPath: string;
		try {
			resolvedPath = resolvePath(rawPath);
		} catch (err) {
			return {
				status: 403,
				body: {
					ok: false,
					error: err instanceof Error ? err.message : "Source path blocked by file access policy.",
					spokenCue: "I can't access that file under your current File Access settings.",
				},
			};
		}
		if (!fileExists(resolvedPath)) {
			return {
				status: 404,
				body: {
					ok: false,
					error: `Source file not found: ${rawPath}`,
					spokenCue: "I couldn't find that source file at the path provided.",
				},
			};
		}
		const toolCallId = `lv_pdf_${newMessageId()}`;
		const input = { path: resolvedPath, question: query };
		const job = jobStore.createJob({
			kind: "pdf",
			chatId,
			toolCallId,
			input,
			activity: `reading source: ${rawPath.slice(0, 60)}`,
		});
		void Promise.resolve(runJob(job.id, input)).catch(() => undefined);
		return {
			status: 200,
			body: {
				ok: true,
				action,
				jobId: job.id,
				path: resolvedPath,
				query,
				status: job.status,
				spokenCue: "I've queued the source reader on that document — keep going and I'll fold in the page reference once it lands.",
			},
		};
	}

	if (action === "log_voice_exchange") {
		const userTranscript = typeof body.userTranscript === "string" ? body.userTranscript.trim() : "";
		const tutorTranscript = typeof body.tutorTranscript === "string" ? body.tutorTranscript.trim() : "";
		if (!userTranscript && !tutorTranscript) {
			return { status: 400, body: { ok: false, error: "log_voice_exchange requires userTranscript or tutorTranscript." } };
		}
		if (turnBusy(chatId)) {
			return {
				status: 409,
				body: {
					ok: false,
					error: "turn-in-flight",
					message: "Cannot log voice exchange while a turn is running.",
				},
			};
		}
		if (hasUnresolvedQuestion(chat.messages)) {
			return {
				status: 409,
				body: {
					ok: false,
					error: "question-pending",
					message: "Cannot log voice exchange while a question is pending.",
				},
			};
		}
		const provider: LiveVoiceProvider | undefined =
			body.provider === "openai" ? "openai" : body.provider === "gemini" ? "gemini" : undefined;
		const marker = newLiveVoiceExchangeMarker({ userTranscript, tutorTranscript, provider });
		chatStore.saveMessages(chatId, [...chat.messages, marker]);
		emitEvent("record-changed", { chatId });
		const updated = chatStore.getChat(chatId) ?? { ...chat, messages: [...chat.messages, marker] };
		return {
			status: 200,
			body: {
				ok: true,
				action,
				chatId,
				messageId: marker.id,
				digest: buildSafeLiveStateDigest(updated, digestOptions),
			},
		};
	}

	return {
		status: 400,
		body: { ok: false, error: `Unknown live-voice bridge action: "${action}".` },
	};
}
