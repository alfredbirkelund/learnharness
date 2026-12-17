/**
 * Pure core Live Voice primitives: 2-second PCM ring buffer, wake-word / PTT / open
 * state machine, anti-leak session state digest, BPE wake-phrase tokenizer, and
 * shared Mini-HUD state contracts.
 *
 * Browser-safe: pure logic + types only, no Node builtins, no IO layers.
 */

import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ChatRecord } from "./contracts/chat.ts";
import { derivePlanStatusesLh } from "./contracts/plan.ts";
import {
	activeProblemOf,
	danglingQuestionOf,
	failedOutputCallIds,
	newMessageId,
	pendingPluginQuestionOf,
	userFacingTextOf,
	type LhMarkerMessage,
	type LhMessage,
} from "./native-messages.ts";
import { phaseAt3Lh, type Phase3 } from "./phases.ts";
import { toolQuestionKind } from "./pending.ts";
import { questionDisplayOptions } from "./question-core.ts";
import { parseQuestionInput } from "./tool-parts.ts";

// ─── Audio & Wake-Word Constants ─────────────────────────────────────────────

export const PCM_SAMPLE_RATE = 16_000;
export const PRE_ROLL_SECONDS = 2;
export const PRE_ROLL_SAMPLES = PCM_SAMPLE_RATE * PRE_ROLL_SECONDS; // 32,000 samples
export const DEFAULT_SILENCE_TIMEOUT_MS = 15_000;
export const DEFAULT_WAKE_PHRASE = "Socrates";
export const DEFAULT_PTT_SHORTCUT = "CommandOrControl+Shift+Space";
export const KWS_MODEL_ID = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01";

// ─── PcmRingBuffer ───────────────────────────────────────────────────────────

/**
 * Fixed-capacity circular buffer of 16-bit signed mono PCM samples (default 2s at
 * 16 kHz = 32,000 samples). Keeps rolling pre-roll audio locally while standing by
 * at $0/min so nothing before the wake-word leaves the device, and flushes the
 * exact chronological pre-roll slice once the wake-word triggers.
 */
export class PcmRingBuffer {
	readonly capacity: number;
	private readonly buffer: Int16Array;
	private writeIndex = 0;
	private count = 0;

	constructor(capacitySamples: number = PRE_ROLL_SAMPLES) {
		if (!Number.isSafeInteger(capacitySamples) || capacitySamples <= 0) {
			throw new RangeError(`PcmRingBuffer capacity must be a positive integer (got ${capacitySamples})`);
		}
		this.capacity = capacitySamples;
		this.buffer = new Int16Array(capacitySamples);
	}

	/** Number of samples currently stored (0 .. capacity). */
	get length(): number {
		return this.count;
	}

	/** Append PCM samples, overwriting the oldest samples on wraparound. */
	write(samples: Int16Array | ArrayLike<number>): void {
		const n = samples.length;
		if (n === 0) return;

		if (n >= this.capacity) {
			// Only the trailing `capacity` samples survive.
			const offset = n - this.capacity;
			if (samples instanceof Int16Array) {
				this.buffer.set(samples.subarray(offset, n), 0);
			} else {
				for (let i = 0; i < this.capacity; i++) {
					this.buffer[i] = clampInt16(samples[offset + i]!);
				}
			}
			this.writeIndex = 0;
			this.count = this.capacity;
			return;
		}

		const firstPart = Math.min(n, this.capacity - this.writeIndex);
		const secondPart = n - firstPart;

		if (samples instanceof Int16Array) {
			this.buffer.set(samples.subarray(0, firstPart), this.writeIndex);
			if (secondPart > 0) {
				this.buffer.set(samples.subarray(firstPart, n), 0);
			}
		} else {
			for (let i = 0; i < firstPart; i++) {
				this.buffer[this.writeIndex + i] = clampInt16(samples[i]!);
			}
			for (let i = 0; i < secondPart; i++) {
				this.buffer[i] = clampInt16(samples[firstPart + i]!);
			}
		}

		this.writeIndex = (this.writeIndex + n) % this.capacity;
		this.count = Math.min(this.capacity, this.count + n);
	}

	/** Return a chronological copy of buffered samples without clearing. */
	peek(): Int16Array {
		if (this.count === 0) return new Int16Array(0);
		const out = new Int16Array(this.count);
		if (this.count < this.capacity) {
			const start = (this.writeIndex - this.count + this.capacity) % this.capacity;
			const firstPart = Math.min(this.count, this.capacity - start);
			out.set(this.buffer.subarray(start, start + firstPart), 0);
			if (firstPart < this.count) {
				out.set(this.buffer.subarray(0, this.count - firstPart), firstPart);
			}
			return out;
		}
		// Full buffer: oldest sample sits at writeIndex.
		const tailLen = this.capacity - this.writeIndex;
		out.set(this.buffer.subarray(this.writeIndex, this.capacity), 0);
		if (this.writeIndex > 0) {
			out.set(this.buffer.subarray(0, this.writeIndex), tailLen);
		}
		return out;
	}

	/** Return all buffered samples in chronological order and clear the ring. */
	flush(): Int16Array {
		const out = this.peek();
		this.clear();
		return out;
	}

	/** Discard buffered samples. */
	clear(): void {
		this.writeIndex = 0;
		this.count = 0;
	}
}

function clampInt16(v: number): number {
	if (!Number.isFinite(v)) return 0;
	if (v > 32767) return 32767;
	if (v < -32768) return -32768;
	return Math.trunc(v);
}

// ─── LiveVoiceStateMachine ───────────────────────────────────────────────────

export type LiveVoiceMode = "wake-word" | "push-to-talk" | "open";
export type LiveVoicePhase = "off" | "standby" | "awake" | "speaking" | "reconnecting";
export type LiveVoiceProvider = "gemini" | "openai";

export type LiveVoiceIntent =
	| { type: "sendActivityStart"; reason: "wake-word" | "push-to-talk" | "open" }
	| { type: "flushPreRoll" }
	| { type: "attachScreenFrame"; reason: "wake-word" | "push-to-talk" | "open" }
	| {
		type: "sendActivityEnd";
		reason: "silence-timeout" | "voice-command" | "push-to-talk-release" | "mode-change" | "stop";
	}
	| { type: "reconnectWithHandle"; handle: string | null };

export interface LiveVoiceState {
	mode: LiveVoiceMode;
	phase: LiveVoicePhase;
	/** False in standby/off/reconnecting or while muted → $0/min audio gate. */
	streamingAudio: boolean;
	wakePhrase: string;
	silenceTimeoutMs: number;
	resumptionHandle: string | null;
	muted: boolean;
	lastWakeAt: number | null;
	lastActivityAt: number | null;
	lastTransitionReason: string | null;
}

export interface LiveVoiceTransition {
	state: LiveVoiceState;
	intents: LiveVoiceIntent[];
}

export interface LiveVoiceStateMachineOptions {
	mode?: LiveVoiceMode;
	wakePhrase?: string;
	silenceTimeoutMs?: number;
	now?: () => number;
}

const SLEEP_COMMAND_RE =
	/^(?:(?:ok(?:ay)?|thanks?|thank\s+you|hey|alright|please)[,\s]+)*(?:(?:[\p{L}\p{N}'-]+(?:\s+[\p{L}\p{N}'-]+){0,2}\s*,\s*)?)(?:please\s+)?(?:stand\s*by(?:\s+for\s+now)?|go\s+to\s+sleep|sleep\s+now|mute\s+yourself|that'?s\s+all(?:\s+for\s+now)?)[.!?\s]*$/iu;

/**
 * Pure deterministic controller for Wake-Word / Push-to-Talk / Open Live Voice.
 * Emits explicit side-effect intents rather than performing network/audio IO directly.
 */
export class LiveVoiceStateMachine {
	private mode: LiveVoiceMode;
	private phase: LiveVoicePhase = "off";
	private wakePhrase: string;
	private silenceTimeoutMs: number;
	private resumptionHandle: string | null = null;
	private muted = false;
	private lastWakeAt: number | null = null;
	private lastActivityAt: number | null = null;
	private lastTransitionReason: string | null = null;
	private readonly now: () => number;

	constructor(options: LiveVoiceStateMachineOptions = {}) {
		this.mode = options.mode ?? "wake-word";
		this.wakePhrase = sanitizeWakePhrase(options.wakePhrase ?? DEFAULT_WAKE_PHRASE);
		this.silenceTimeoutMs = normalizeSilenceTimeout(options.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS);
		this.now = options.now ?? (() => Date.now());
	}

	getState(): LiveVoiceState {
		const streamingAudio = !this.muted && (this.phase === "awake" || this.phase === "speaking");
		return {
			mode: this.mode,
			phase: this.phase,
			streamingAudio,
			wakePhrase: this.wakePhrase,
			silenceTimeoutMs: this.silenceTimeoutMs,
			resumptionHandle: this.resumptionHandle,
			muted: this.muted,
			lastWakeAt: this.lastWakeAt,
			lastActivityAt: this.lastActivityAt,
			lastTransitionReason: this.lastTransitionReason,
		};
	}

	private result(intents: LiveVoiceIntent[] = []): LiveVoiceTransition {
		return { state: this.getState(), intents };
	}

	start(mode?: LiveVoiceMode): LiveVoiceTransition {
		if (mode) this.mode = mode;
		const ts = this.now();
		if (this.mode === "open") {
			this.phase = "awake";
			this.lastWakeAt = ts;
			this.lastActivityAt = ts;
			this.lastTransitionReason = "start-open";
			return this.result([
				{ type: "sendActivityStart", reason: "open" },
				{ type: "attachScreenFrame", reason: "open" },
			]);
		}
		this.phase = "standby";
		this.lastTransitionReason = `start-${this.mode}`;
		return this.result([]);
	}

	setMode(mode: LiveVoiceMode): LiveVoiceTransition {
		if (this.mode === mode) return this.result([]);
		const prevPhase = this.phase;
		this.mode = mode;
		this.lastTransitionReason = `mode:${mode}`;
		if (prevPhase === "off" || prevPhase === "reconnecting") {
			return this.result([]);
		}
		if (mode === "open") {
			if (prevPhase === "standby") {
				const ts = this.now();
				this.phase = "awake";
				this.lastWakeAt = ts;
				this.lastActivityAt = ts;
				return this.result([
					{ type: "sendActivityStart", reason: "open" },
					{ type: "attachScreenFrame", reason: "open" },
				]);
			}
			return this.result([]);
		}
		// Switching into wake-word or push-to-talk returns active session to $0/min standby.
		if (prevPhase === "awake" || prevPhase === "speaking") {
			this.phase = "standby";
			return this.result([{ type: "sendActivityEnd", reason: "mode-change" }]);
		}
		return this.result([]);
	}

	setWakePhrase(phrase: string): LiveVoiceTransition {
		this.wakePhrase = sanitizeWakePhrase(phrase);
		return this.result([]);
	}

	setSilenceTimeoutMs(ms: number): LiveVoiceTransition {
		this.silenceTimeoutMs = normalizeSilenceTimeout(ms);
		return this.result([]);
	}

	setMuted(muted: boolean): LiveVoiceTransition {
		this.muted = Boolean(muted);
		this.lastTransitionReason = this.muted ? "muted" : "unmuted";
		return this.result([]);
	}

	onWakeWordDetected(keyword?: string): LiveVoiceTransition {
		if (this.phase === "off" || this.phase === "reconnecting") return this.result([]);
		const ts = this.now();
		if (this.phase === "standby") {
			this.phase = "awake";
			this.lastWakeAt = ts;
			this.lastActivityAt = ts;
			this.lastTransitionReason = keyword ? `wake:${keyword}` : "wake-word";
			return this.result([
				{ type: "sendActivityStart", reason: "wake-word" },
				{ type: "flushPreRoll" },
				{ type: "attachScreenFrame", reason: "wake-word" },
			]);
		}
		// Already awake/speaking: extend activity window without duplicate activityStart.
		this.lastActivityAt = ts;
		return this.result([]);
	}

	onPushToTalkStart(): LiveVoiceTransition {
		if (this.phase === "off" || this.phase === "reconnecting") return this.result([]);
		const ts = this.now();
		if (this.phase === "standby") {
			this.phase = "awake";
			this.lastWakeAt = ts;
			this.lastActivityAt = ts;
			this.lastTransitionReason = "ptt-start";
			return this.result([
				{ type: "sendActivityStart", reason: "push-to-talk" },
				{ type: "flushPreRoll" },
				{ type: "attachScreenFrame", reason: "push-to-talk" },
			]);
		}
		this.lastActivityAt = ts;
		return this.result([]);
	}

	onPushToTalkEnd(): LiveVoiceTransition {
		if (this.mode !== "push-to-talk") return this.result([]);
		if (this.phase !== "awake" && this.phase !== "speaking") return this.result([]);
		this.phase = "standby";
		this.lastTransitionReason = "ptt-end";
		return this.result([{ type: "sendActivityEnd", reason: "push-to-talk-release" }]);
	}

	onAudioActivity(source: "user" | "tutor" = "user"): LiveVoiceTransition {
		if (this.phase !== "awake" && this.phase !== "speaking") return this.result([]);
		this.lastActivityAt = this.now();
		if (source === "tutor") {
			this.phase = "speaking";
			this.lastTransitionReason = "tutor-speaking";
		} else if (this.phase === "speaking") {
			// Learner barge-in interrupts tutor speech and returns to listening awake state.
			this.phase = "awake";
			this.lastTransitionReason = "barge-in";
		}
		return this.result([]);
	}

	onTutorReplyFinished(): LiveVoiceTransition {
		if (this.phase !== "speaking" && this.phase !== "awake") return this.result([]);
		this.phase = "awake";
		this.lastActivityAt = this.now();
		this.lastTransitionReason = "tutor-reply-finished";
		return this.result([]);
	}

	onTranscriptText(text: string): LiveVoiceTransition {
		if (this.phase !== "awake" && this.phase !== "speaking") return this.result([]);
		if (typeof text !== "string" || !text.trim()) return this.result([]);
		if (SLEEP_COMMAND_RE.test(text.trim())) {
			this.phase = "standby";
			this.lastTransitionReason = "voice-command:sleep";
			return this.result([{ type: "sendActivityEnd", reason: "voice-command" }]);
		}
		this.lastActivityAt = this.now();
		return this.result([]);
	}

	onSilenceTimeout(elapsedMs?: number): LiveVoiceTransition {
		if (this.mode !== "wake-word") return this.result([]);
		if (this.phase !== "awake") return this.result([]);
		const elapsed = elapsedMs ?? (this.lastActivityAt !== null ? this.now() - this.lastActivityAt : this.silenceTimeoutMs);
		if (elapsed < this.silenceTimeoutMs) return this.result([]);
		this.phase = "standby";
		this.lastTransitionReason = "silence-timeout";
		return this.result([{ type: "sendActivityEnd", reason: "silence-timeout" }]);
	}

	onSessionResumptionUpdate(handle: string): LiveVoiceTransition {
		if (typeof handle === "string" && handle.trim()) {
			this.resumptionHandle = handle.trim();
		}
		return this.result([]);
	}

	onDisconnected(reason?: string): LiveVoiceTransition {
		if (this.phase === "off") return this.result([]);
		this.phase = "reconnecting";
		this.lastTransitionReason = reason ? `disconnected:${reason}` : "disconnected";
		return this.result([{ type: "reconnectWithHandle", handle: this.resumptionHandle }]);
	}

	onReconnected(): LiveVoiceTransition {
		if (this.phase !== "reconnecting") return this.result([]);
		const ts = this.now();
		if (this.mode === "open") {
			this.phase = "awake";
			this.lastActivityAt = ts;
			this.lastTransitionReason = "reconnected-open";
			return this.result([{ type: "sendActivityStart", reason: "open" }]);
		}
		this.phase = "standby";
		this.lastTransitionReason = "reconnected-standby";
		return this.result([]);
	}

	stop(): LiveVoiceTransition {
		const wasActive = this.phase === "awake" || this.phase === "speaking";
		this.phase = "off";
		this.lastTransitionReason = "stopped";
		return this.result(wasActive ? [{ type: "sendActivityEnd", reason: "stop" }] : []);
	}
}

export function sanitizeWakePhrase(raw: string): string {
	const cleaned = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 64) : "";
	return cleaned || DEFAULT_WAKE_PHRASE;
}

function normalizeSilenceTimeout(ms: number): number {
	if (!Number.isFinite(ms) || ms < 1_000) return DEFAULT_SILENCE_TIMEOUT_MS;
	return Math.min(120_000, Math.round(ms));
}

// ─── Anti-Leak Live State Digest ─────────────────────────────────────────────

/**
 * Keys that carry hidden solutions, grading rubrics, or answer keys and MUST NEVER
 * leak into Live Voice digests or system instructions.
 */
export const FORBIDDEN_GRADING_KEYS = new Set([
	"correctanswer",
	"correctanswers",
	"modelsolution",
	"solution",
	"rubric",
	"answerkey",
	"expectedanswer",
	"expectedoutput",
	"gradingnotes",
	"correctoption",
	"correctvalues",
	"answerindex",
	"hiddentests",
	"referencesolution",
	"correctindices",
	"committedanswer",
	"committed",
	"solutionreveal",
	"explanation",
	"grading",
	"verdict",
]);

function isForbiddenGradingKey(key: string): boolean {
	const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
	return FORBIDDEN_GRADING_KEYS.has(normalized);
}

/**
 * Recursively strips every hidden solution/grading/answer-key field from arbitrary
 * nested JSON-compatible structures (questions, tool payloads, metadata).
 */
export function stripHiddenGradingFields<T>(value: T, depth = 0): T {
	if (value === null || value === undefined || typeof value !== "object") {
		return value;
	}
	// Fail closed beyond depth limit so deeply nested payloads can never bypass stripping.
	if (depth > 16) {
		return undefined as unknown as T;
	}
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		for (const item of value) {
			const stripped = stripHiddenGradingFields(item, depth + 1);
			if (stripped !== undefined) out.push(stripped);
		}
		return out as unknown as T;
	}
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (isForbiddenGradingKey(key)) continue;
		const stripped = stripHiddenGradingFields(entry, depth + 1);
		if (stripped !== undefined) out[key] = stripped;
	}
	return out as T;
}

export interface SafeActiveQuestionDigest {
	toolCallId: string;
	kind: "quiz" | "explain" | "ask" | "problem" | "plugin-question" | "plugin-problem";
	prompt: string;
	details?: string;
	options?: Array<{ label: string }>;
}

export interface SafeTurnDigest {
	role: "learner" | "tutor" | "voice";
	text: string;
}

export interface SafeLiveStateDigest {
	chatId: string;
	subject: string;
	kind: "teach" | "practice";
	domainProfile: string;
	targetDepth: string;
	currentPhase: Phase3;
	currentPlanNode: { id: string; title: string; summary?: string } | null;
	activeQuestion: SafeActiveQuestionDigest | null;
	recentTurns: SafeTurnDigest[];
}

export interface LiveStateDigestOptions {
	domainProfile?: string;
	targetDepth?: string;
	maxTurns?: number;
	maxTurnChars?: number;
}

function truncateText(text: string, maxChars: number): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxChars) return normalized;
	return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractActiveQuestionDigest(messages: readonly LhMessage[], maxChars: number): SafeActiveQuestionDigest | null {
	const pluginPending = pendingPluginQuestionOf(messages);
	if (pluginPending) {
		const safeInput = stripHiddenGradingFields(pluginPending.input) as Record<string, unknown> | null;
		const safePayload = safeInput && typeof safeInput.payload === "object" && safeInput.payload !== null
			? (safeInput.payload as Record<string, unknown>)
			: null;
		const rawPrompt =
			typeof safeInput?.question === "string"
				? safeInput.question
				: typeof safePayload?.prompt === "string"
					? safePayload.prompt
					: pluginPending.label || "Active question";
		const rawOptions = Array.isArray(safePayload?.options) ? safePayload.options : undefined;
		const options = rawOptions
			?.map((opt) => {
				if (typeof opt === "string") return { label: truncateText(opt, 180) };
				if (opt && typeof opt === "object" && typeof (opt as { label?: unknown }).label === "string") {
					return { label: truncateText((opt as { label: string }).label, 180) };
				}
				return null;
			})
			.filter((o): o is { label: string } => o !== null);
		return {
			toolCallId: pluginPending.occurrence.toolCallId,
			kind: "plugin-question",
			prompt: truncateText(rawPrompt, maxChars),
			...(options && options.length > 0 ? { options } : {}),
		};
	}

	const dangling = danglingQuestionOf(messages);
	if (dangling) {
		const kind = toolQuestionKind(dangling.tool);
		const parsed = parseQuestionInput(dangling.tool, dangling.input);
		const safeRaw = stripHiddenGradingFields(dangling.input) as Record<string, unknown> | null;
		const questionText =
			(parsed && typeof parsed.question === "string" ? parsed.question : undefined) ??
			(typeof safeRaw?.question === "string" ? safeRaw.question : "");
		const detailsText =
			(parsed && typeof parsed.details === "string" ? parsed.details : undefined) ??
			(typeof safeRaw?.details === "string" ? safeRaw.details : undefined);
		let options: Array<{ label: string }> | undefined;
		if (parsed && "options" in parsed && Array.isArray(parsed.options) && parsed.options.length > 0) {
			try {
				const displayed = questionDisplayOptions(
					parsed.options,
					kind,
					Boolean("multiSelect" in parsed && parsed.multiSelect),
					dangling.toolCallId,
				);
				options = displayed.options.map((o) => ({ label: truncateText(o.label, 180) }));
			} catch {
				options = parsed.options
					.filter((o): o is { label: string } => typeof o?.label === "string" && o.label.trim().length > 0)
					.map((o) => ({ label: truncateText(o.label, 180) }));
			}
		}
		return {
			toolCallId: dangling.toolCallId,
			kind,
			prompt: truncateText(questionText || "Active question", maxChars),
			...(detailsText?.trim() ? { details: truncateText(detailsText, 240) } : {}),
			...(options && options.length > 0 ? { options } : {}),
		};
	}

	const activeProblem = activeProblemOf(messages);
	if (activeProblem) {
		const safeInput = stripHiddenGradingFields(activeProblem.input) as Record<string, unknown> | null;
		const statement =
			typeof safeInput?.statement === "string"
				? safeInput.statement
				: typeof safeInput?.prompt === "string"
					? safeInput.prompt
					: activeProblem.pluginProblem?.label || "Active practice problem";
		return {
			toolCallId: activeProblem.toolCallId,
			kind: activeProblem.pluginProblem ? "plugin-problem" : "problem",
			prompt: truncateText(statement, maxChars),
		};
	}

	return null;
}

function extractRecentTurns(messages: readonly LhMessage[], maxTurns: number, maxTurnChars: number): SafeTurnDigest[] {
	const failedCalls = failedOutputCallIds(messages);
	const turns: SafeTurnDigest[] = [];

	for (const message of messages) {
		if (message.role === "user") {
			const parts = userFacingTextOf(message.content);
			const joined = parts.join(" ").trim();
			if (joined) turns.push({ role: "learner", text: truncateText(joined, maxTurnChars) });
			continue;
		}
		if (message.role === "assistant") {
			const assistant = message as AssistantMessage;
			if (assistant.stopReason === "error" || assistant.stopReason === "aborted") continue;
			const parts = userFacingTextOf(assistant.content, failedCalls);
			const joined = parts.join(" ").trim();
			if (joined) turns.push({ role: "tutor", text: truncateText(joined, maxTurnChars) });
			continue;
		}
		if (message.role === "custom") {
			const marker = message as LhMarkerMessage;
			if (marker.customType === "live-voice-exchange" && marker.content.trim()) {
				turns.push({ role: "voice", text: truncateText(marker.content, maxTurnChars) });
			} else if (marker.customType === "practice-thinking") {
				const safeDetails = stripHiddenGradingFields(marker.details) as { text?: unknown } | null;
				if (typeof safeDetails?.text === "string" && safeDetails.text.trim()) {
					turns.push({ role: "learner", text: truncateText(safeDetails.text, maxTurnChars) });
				}
			}
			continue;
		}
		if (message.role === "toolResult") {
			// Never copy raw tool result payloads that might include committed solutions or rubrics.
			const result = message as ToolResultMessage;
			if (result.isError) continue;
			const safeDetails = stripHiddenGradingFields(result.details) as {
				questionText?: unknown;
				text?: unknown;
				dontKnow?: unknown;
				answers?: Array<{ label?: unknown }>;
			} | null;
			if (safeDetails && typeof safeDetails.questionText === "string") {
				const chosen = safeDetails.dontKnow === true
					? "I don't know"
					: typeof safeDetails.text === "string" && safeDetails.text.trim()
						? safeDetails.text.trim()
						: Array.isArray(safeDetails.answers)
							? safeDetails.answers.map((a) => (typeof a?.label === "string" ? a.label : "")).filter(Boolean).join(", ")
							: "";
				if (chosen) {
					turns.push({ role: "learner", text: truncateText(`Answered: ${chosen}`, maxTurnChars) });
				}
			}
		}
	}

	return turns.slice(-Math.max(1, maxTurns));
}

/**
 * Builds a compact, strictly read-only, anti-leak digest of a LearnHarness session
 * suitable for injecting into a Live Voice session's system instructions.
 *
 * Guarantees: hidden solution/grading keys (`correctAnswer`, `modelSolution`,
 * `rubric`, `answerKey`, `expectedAnswer`, `correctValues`, `correctOption`, etc.)
 * are deeply stripped and never included.
 */
export function buildSafeLiveStateDigest(
	chat: Pick<ChatRecord, "id" | "title" | "kind" | "tree" | "messages"> & {
		pedagogy?: { primaryProfile?: string; targetDepth?: string };
	},
	options: LiveStateDigestOptions = {},
): SafeLiveStateDigest {
	const maxTurns = options.maxTurns ?? 4;
	const maxTurnChars = options.maxTurnChars ?? 400;
	const messages = Array.isArray(chat.messages) ? chat.messages : [];
	const currentPhase = phaseAt3Lh(messages);

	let currentPlanNode: SafeLiveStateDigest["currentPlanNode"] = null;
	if (chat.tree && Array.isArray(chat.tree.nodes) && chat.tree.nodes.length > 0) {
		const statuses = derivePlanStatusesLh(chat.tree, messages);
		const node = statuses.current ? chat.tree.nodes.find((n) => n.id === statuses.current) : null;
		if (node) {
			currentPlanNode = {
				id: node.id,
				title: node.title,
				...(node.summary ? { summary: truncateText(node.summary, 200) } : {}),
			};
		}
	}

	const activeQuestion = extractActiveQuestionDigest(messages, 500);
	const recentTurns = extractRecentTurns(messages, maxTurns, maxTurnChars);

	const digest: SafeLiveStateDigest = {
		chatId: chat.id,
		subject: chat.title || "Untitled session",
		kind: chat.kind === "practice" ? "practice" : "teach",
		domainProfile: options.domainProfile ?? chat.pedagogy?.primaryProfile ?? "default",
		targetDepth: options.targetDepth ?? chat.pedagogy?.targetDepth ?? "L4",
		currentPhase,
		currentPlanNode,
		activeQuestion,
		recentTurns,
	};

	return stripHiddenGradingFields(digest);
}

/**
 * Renders the Live Voice system instruction strictly from a sanitized digest.
 */
export function buildLiveVoiceSystemInstruction(
	digest: SafeLiveStateDigest,
	options: { wakePhrase?: string; screenSourceLabel?: string | null } = {},
): string {
	const safe = stripHiddenGradingFields(digest);
	const lines: string[] = [
		"You are LearnHarness Live Voice — a concise, interruptible Socratic voice tutor.",
		"Keep spoken replies short (1–3 sentences), natural, and easy to interrupt.",
		"Never blurt out final answers, completed formulas, or hidden solutions; guide the learner with targeted Socratic cues.",
		"When the learner asks to verify work, inspect a formula/code/screen error, or advance the lesson, call the NON_BLOCKING tool `ask_reasoning_tutor` while giving a brief natural bridge.",
		"Use `request_visual` for interactive demos or diagrams, `read_source_page` to inspect PDFs/sources, and `log_voice_exchange` after meaningful voice back-and-forth.",
		"",
		"## Session Digest (Read-Only)",
		`- Subject: ${safe.subject}`,
		`- Session kind: ${safe.kind} | Phase: ${safe.currentPhase}`,
		`- Domain profile: ${safe.domainProfile} | Target depth: ${safe.targetDepth}`,
	];

	if (options.wakePhrase) {
		lines.push(`- Wake name: ${sanitizeWakePhrase(options.wakePhrase)}`);
	}
	if (options.screenSourceLabel) {
		lines.push(`- Passive screen share active: ${options.screenSourceLabel} (comment only on legible content).`);
	}
	if (safe.currentPlanNode) {
		lines.push(
			`- Current plan node: ${safe.currentPlanNode.title} (${safe.currentPlanNode.id})${safe.currentPlanNode.summary ? ` — ${safe.currentPlanNode.summary}` : ""}`,
		);
	}
	if (safe.activeQuestion) {
		lines.push(`- Active ${safe.activeQuestion.kind}: ${safe.activeQuestion.prompt}`);
		if (safe.activeQuestion.options && safe.activeQuestion.options.length > 0) {
			lines.push(
				`  Options: ${safe.activeQuestion.options.map((o, idx) => `${String.fromCharCode(65 + idx)}) ${o.label}`).join(" | ")}`,
			);
		}
	}
	if (safe.recentTurns.length > 0) {
		lines.push("", "## Recent Exchanges");
		for (const turn of safe.recentTurns) {
			const who = turn.role === "learner" ? "Learner" : turn.role === "tutor" ? "Tutor" : "Voice";
			lines.push(`- ${who}: ${turn.text}`);
		}
	}

	return lines.join("\n");
}

/** Construct a neutral native voice-exchange marker for canonical ChatRecord persistence. */
export function newLiveVoiceExchangeMarker(input: {
	userTranscript?: string;
	tutorTranscript?: string;
	provider?: LiveVoiceProvider;
}): LhMarkerMessage {
	const userText = typeof input.userTranscript === "string" ? input.userTranscript.trim() : "";
	const tutorText = typeof input.tutorTranscript === "string" ? input.tutorTranscript.trim() : "";
	const parts: string[] = ["[Live voice exchange]"];
	if (userText) parts.push(`Learner (voice): ${userText}`);
	if (tutorText) parts.push(`Tutor (voice): ${tutorText}`);
	return {
		id: newMessageId(),
		role: "custom",
		customType: "live-voice-exchange",
		content: parts.join("\n"),
		display: true,
		details: {
			userTranscript: userText || undefined,
			tutorTranscript: tutorText || undefined,
			provider: input.provider,
		},
		timestamp: Date.now(),
	};
}

// ─── Wake-Phrase BPE Tokenizer (sherpa-onnx keywords.txt) ────────────────────

export interface WakePhraseTokenization {
	phrase: string;
	tokens: string[];
	keywordsLine: string;
	unknownChars: string[];
}

const SENTENCEPIECE_PREFIX = "\u2581"; // ▁

/**
 * Converts an arbitrary custom wake phrase (e.g. "Socrates", "Hey Atlas", "Tutor")
 * into sherpa-onnx `keywords.txt` BPE tokens using greedy longest-piece matching
 * against the KWS model's `tokens.txt` — zero model training required.
 */
export function tokenizeWakePhrase(phrase: string, tokensText: string): WakePhraseTokenization {
	const cleaned = typeof phrase === "string" ? phrase.replace(/\s+/g, " ").trim() : "";
	if (!cleaned) {
		throw new Error("Wake phrase must be non-empty.");
	}

	const vocab = new Set<string>();
	let usesSentencePiece = false;
	let upperCount = 0;
	let lowerCount = 0;

	for (const rawLine of tokensText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const token = line.split(/\s+/)[0]!;
		if (!token || (token.startsWith("<") && token.endsWith(">"))) continue;
		vocab.add(token);
		if (token.startsWith(SENTENCEPIECE_PREFIX)) usesSentencePiece = true;
		const letters = token.replace(/[^A-Za-z]/g, "");
		if (letters.length > 0) {
			if (letters === letters.toUpperCase()) upperCount++;
			else if (letters === letters.toLowerCase()) lowerCount++;
		}
	}

	if (vocab.size === 0) {
		throw new Error("tokens.txt contains no usable BPE tokens.");
	}

	const preferUpper = upperCount > lowerCount;
	const words = cleaned
		.replace(/[^\p{L}\p{N}' -]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);

	if (words.length === 0) {
		throw new Error("Wake phrase must contain at least one word.");
	}

	const tokens: string[] = [];
	const unknownChars: string[] = [];

	const matchSegment = (segment: string): { matched: string[]; unknown: string[] } => {
		const matched: string[] = [];
		const unknown: string[] = [];
		let pos = 0;
		while (pos < segment.length) {
			let found: string | null = null;
			for (let end = segment.length; end > pos; end--) {
				const candidate = segment.slice(pos, end);
				if (vocab.has(candidate)) {
					found = candidate;
					pos = end;
					break;
				}
			}
			if (found !== null) {
				matched.push(found);
				continue;
			}
			// Try alternate case for the single character before marking unknown.
			const ch = segment[pos]!;
			const alt = ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase();
			if (vocab.has(alt)) {
				matched.push(alt);
			} else if (ch !== SENTENCEPIECE_PREFIX) {
				unknown.push(ch);
			}
			pos++;
		}
		return { matched, unknown };
	};

	for (const rawWord of words) {
		const cased = preferUpper ? rawWord.toUpperCase() : rawWord.toLowerCase();
		const target = usesSentencePiece ? `${SENTENCEPIECE_PREFIX}${cased}` : cased;
		let result = matchSegment(target);

		// If the vocab did not include the SentencePiece-prefixed form, try bare word.
		if (usesSentencePiece && result.matched.length === 0) {
			result = matchSegment(cased);
		}
		// Fallback to opposite case if initial casing produced zero tokens.
		if (result.matched.length === 0) {
			const altCased = preferUpper ? rawWord.toLowerCase() : rawWord.toUpperCase();
			const altTarget = usesSentencePiece ? `${SENTENCEPIECE_PREFIX}${altCased}` : altCased;
			result = matchSegment(altTarget);
			if (usesSentencePiece && result.matched.length === 0) {
				result = matchSegment(altCased);
			}
		}

		tokens.push(...result.matched);
		unknownChars.push(...result.unknown);
	}

	if (tokens.length === 0) {
		throw new Error(`Wake phrase "${cleaned}" produced zero BPE tokens against tokens.txt.`);
	}
	const displayName = cleaned.replace(/\s+/g, "_");
	const keywordsLine = `${tokens.join(" ")} @${displayName}`;
	return {
		phrase: cleaned,
		tokens,
		keywordsLine,
		unknownChars,
	};
}

// ─── Mini-HUD Shared Contract ────────────────────────────────────────────────

export interface MiniHudState {
	chatId: string | null;
	subject: string;
	mode: LiveVoiceMode;
	phase: LiveVoicePhase;
	provider: LiveVoiceProvider;
	wakePhrase: string;
	muted: boolean;
	streamingAudio: boolean;
	screenActive: boolean;
	screenSourceLabel: string | null;
	activeQuestion: string | null;
	latestCue: string | null;
	demoReady: { jobId: string; kind: "demo" | "visual"; title: string; at: number } | null;
	updatedAt: number;
}

export type MiniHudAction =
	| { type: "mute"; muted?: boolean }
	| { type: "ptt-start" }
	| { type: "ptt-end" }
	| { type: "simulate-wake" }
	| { type: "expand-main" }
	| { type: "open-demo"; jobId?: string };

export function defaultMiniHudState(): MiniHudState {
	return {
		chatId: null,
		subject: "LearnHarness",
		mode: "wake-word",
		phase: "standby",
		provider: "gemini",
		wakePhrase: DEFAULT_WAKE_PHRASE,
		muted: false,
		streamingAudio: false,
		screenActive: false,
		screenSourceLabel: null,
		activeQuestion: null,
		latestCue: null,
		demoReady: null,
		updatedAt: Date.now(),
	};
}
