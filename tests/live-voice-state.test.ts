import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	DEFAULT_SILENCE_TIMEOUT_MS,
	LiveVoiceStateMachine,
	PCM_SAMPLE_RATE,
	PRE_ROLL_SAMPLES,
	PcmRingBuffer,
	buildLiveVoiceSystemInstruction,
	buildSafeLiveStateDigest,
	danglingQuestionOf,
	endsInFailedTurn,
	failedResponseAtEnd,
	newLiveVoiceExchangeMarker,
	retryDrops,
	stripHiddenGradingFields,
	toLlmMessages,
	tokenizeWakePhrase,
	type ChatRecord,
	type LhMessage,
} from "../src/core/index.ts";
import { emit, subscribe } from "../src/core/events.ts";
import { handleLiveVoiceBridge, mintLiveVoiceToken } from "../src/server/live-voice.ts";
import * as tokenRoute from "../app/api/live-voice/token/route.ts";
import { metadata as miniHudPageMetadata } from "../app/mini-hud/page.tsx";
import { findNewlyFinishedVisualJob, parseJobsPayload } from "../components/mini-hud.tsx";

describe("PcmRingBuffer (exact 2s pre-roll wraparound)", () => {
	it("handles empty, partial, exact capacity (32,000), 2.5x overflow wraparound, and repeated flushes", () => {
		assert.equal(PCM_SAMPLE_RATE, 16_000);
		assert.equal(PRE_ROLL_SAMPLES, 32_000);

		const ring = new PcmRingBuffer();
		assert.equal(ring.capacity, 32_000);
		assert.equal(ring.length, 0);
		assert.equal(ring.flush().length, 0);

		// Partial fill
		const partial = new Int16Array([10, -20, 30, -40, 50]);
		ring.write(partial);
		assert.equal(ring.length, 5);
		assert.deepEqual([...ring.peek()], [10, -20, 30, -40, 50]);
		assert.deepEqual([...ring.flush()], [10, -20, 30, -40, 50]);
		assert.equal(ring.length, 0);

		// Exact 32,000 samples (2 seconds at 16 kHz)
		const exact = new Int16Array(PRE_ROLL_SAMPLES);
		for (let i = 0; i < PRE_ROLL_SAMPLES; i++) exact[i] = (i % 30_000) - 15_000;
		ring.write(exact);
		assert.equal(ring.length, PRE_ROLL_SAMPLES);
		const flushedExact = ring.flush();
		assert.equal(flushedExact.length, PRE_ROLL_SAMPLES);
		assert.deepEqual(flushedExact, exact);
		assert.equal(ring.length, 0);

		// 2.5x overflow wraparound via realistic 2048-sample worklet frames (80,000 samples total)
		const totalSamples = Math.round(PRE_ROLL_SAMPLES * 2.5);
		const all = new Int16Array(totalSamples);
		for (let i = 0; i < totalSamples; i++) all[i] = ((i * 7) % 60_000) - 30_000;

		const chunkSize = 2048;
		for (let offset = 0; offset < totalSamples; offset += chunkSize) {
			ring.write(all.subarray(offset, Math.min(totalSamples, offset + chunkSize)));
		}
		assert.equal(ring.length, PRE_ROLL_SAMPLES);
		const flushedWrap = ring.flush();
		assert.equal(flushedWrap.length, PRE_ROLL_SAMPLES);
		assert.deepEqual(flushedWrap, all.subarray(totalSamples - PRE_ROLL_SAMPLES));

		// Single write larger than capacity keeps exact trailing capacity
		ring.write(all);
		assert.equal(ring.length, PRE_ROLL_SAMPLES);
		assert.deepEqual(ring.flush(), all.subarray(totalSamples - PRE_ROLL_SAMPLES));

		// Repeated flush/write cycle remains clean
		ring.write(new Int16Array([1, 2, 3]));
		ring.write(new Int16Array([4, 5]));
		assert.deepEqual([...ring.flush()], [1, 2, 3, 4, 5]);
		assert.equal(ring.flush().length, 0);
	});
});

describe("LiveVoiceStateMachine", () => {
	it("drives Wake-Word -> Awake (pre-roll + frame) -> 15s silence timeout -> $0/m Standby", () => {
		let clock = 10_000;
		const sm = new LiveVoiceStateMachine({ mode: "wake-word", wakePhrase: "Socrates", now: () => clock });
		assert.equal(sm.getState().phase, "off");
		assert.equal(sm.getState().streamingAudio, false);

		// Start in wake-word mode -> $0/min standby
		const started = sm.start();
		assert.equal(started.state.phase, "standby");
		assert.equal(started.state.streamingAudio, false);
		assert.deepEqual(started.intents, []);

		// Wake-word detected -> awake + activityStart + flushPreRoll + attachScreenFrame
		clock = 12_000;
		const woke = sm.onWakeWordDetected("Socrates");
		assert.equal(woke.state.phase, "awake");
		assert.equal(woke.state.streamingAudio, true);
		assert.deepEqual(woke.intents, [
			{ type: "sendActivityStart", reason: "wake-word" },
			{ type: "flushPreRoll" },
			{ type: "attachScreenFrame", reason: "wake-word" },
		]);

		// Tutor starts speaking, learner barges in, tutor finishes
		clock = 13_000;
		assert.equal(sm.onAudioActivity("tutor").state.phase, "speaking");
		clock = 13_500;
		assert.equal(sm.onAudioActivity("user").state.phase, "awake");
		clock = 14_000;
		assert.equal(sm.onAudioActivity("tutor").state.phase, "speaking");
		clock = 15_000;
		assert.equal(sm.onTutorReplyFinished().state.phase, "awake");

		// Silence below 15s stays awake
		clock = 15_000 + DEFAULT_SILENCE_TIMEOUT_MS - 1;
		const notYet = sm.onSilenceTimeout();
		assert.equal(notYet.state.phase, "awake");
		assert.deepEqual(notYet.intents, []);

		// At 15s silence -> activityEnd + back to $0/m standby
		clock = 15_000 + DEFAULT_SILENCE_TIMEOUT_MS;
		const slept = sm.onSilenceTimeout();
		assert.equal(slept.state.phase, "standby");
		assert.equal(slept.state.streamingAudio, false);
		assert.deepEqual(slept.intents, [{ type: "sendActivityEnd", reason: "silence-timeout" }]);
	});

	it('handles "stand by" / "sleep" voice commands, Push-to-Talk, Open mode, and session_resumption_update reconnects', () => {
		let clock = 50_000;
		const sm = new LiveVoiceStateMachine({ mode: "wake-word", now: () => clock });
		sm.start();
		sm.onWakeWordDetected("Socrates");

		// Explicit "stand by" voice command sleeps immediately
		const standBy = sm.onTranscriptText("Okay Socrates, stand by for now.");
		assert.equal(standBy.state.phase, "standby");
		assert.equal(standBy.state.streamingAudio, false);
		assert.deepEqual(standBy.intents, [{ type: "sendActivityEnd", reason: "voice-command" }]);

		// Conversational mention of "sleep" or bare "sleep" must NOT trigger standby!
		sm.onWakeWordDetected("Socrates");
		const pythonSleep = sm.onTranscriptText("how does Python sleep work?");
		assert.equal(pythonSleep.state.phase, "awake");
		assert.deepEqual(pythonSleep.intents, []);
		const bareSleep = sm.onTranscriptText("sleep");
		assert.equal(bareSleep.state.phase, "awake");
		assert.deepEqual(bareSleep.intents, []);

		// Explicit "go to sleep" / "sleep now" command DOES sleep
		const sleepCmd = sm.onTranscriptText("go to sleep");
		assert.equal(sleepCmd.state.phase, "standby");
		assert.deepEqual(sleepCmd.intents, [{ type: "sendActivityEnd", reason: "voice-command" }]);

		// Push-to-Talk press/release
		sm.setMode("push-to-talk");
		const pttDown = sm.onPushToTalkStart();
		assert.equal(pttDown.state.phase, "awake");
		assert.equal(pttDown.state.streamingAudio, true);
		assert.deepEqual(pttDown.intents, [
			{ type: "sendActivityStart", reason: "push-to-talk" },
			{ type: "flushPreRoll" },
			{ type: "attachScreenFrame", reason: "push-to-talk" },
		]);
		const pttUp = sm.onPushToTalkEnd();
		assert.equal(pttUp.state.phase, "standby");
		assert.equal(pttUp.state.streamingAudio, false);
		assert.deepEqual(pttUp.intents, [{ type: "sendActivityEnd", reason: "push-to-talk-release" }]);

		// Open mode starts streaming immediately and switching back sends activityEnd
		const openRes = sm.setMode("open");
		assert.equal(openRes.state.phase, "awake");
		assert.equal(openRes.state.streamingAudio, true);
		assert.deepEqual(openRes.intents, [
			{ type: "sendActivityStart", reason: "open" },
			{ type: "attachScreenFrame", reason: "open" },
		]);
		const backToWake = sm.setMode("wake-word");
		assert.equal(backToWake.state.phase, "standby");
		assert.deepEqual(backToWake.intents, [{ type: "sendActivityEnd", reason: "mode-change" }]);

		// Session resumption handle survives disconnect -> reconnect
		sm.onSessionResumptionUpdate("resume-handle-xyz-99");
		const disc = sm.onDisconnected("ws-1006");
		assert.equal(disc.state.phase, "reconnecting");
		assert.equal(disc.state.streamingAudio, false);
		assert.equal(disc.state.resumptionHandle, "resume-handle-xyz-99");
		assert.deepEqual(disc.intents, [{ type: "reconnectWithHandle", handle: "resume-handle-xyz-99" }]);

		const reconn = sm.onReconnected();
		assert.equal(reconn.state.phase, "standby");
		assert.equal(reconn.state.resumptionHandle, "resume-handle-xyz-99");

		// Stop from awake emits sendActivityEnd("stop")
		sm.onWakeWordDetected("Socrates");
		const stopped = sm.stop();
		assert.equal(stopped.state.phase, "off");
		assert.equal(stopped.state.streamingAudio, false);
		assert.deepEqual(stopped.intents, [{ type: "sendActivityEnd", reason: "stop" }]);
	});
});

describe("Anti-leak buildSafeLiveStateDigest & buildLiveVoiceSystemInstruction", () => {
	const SECRET_CANARIES = [
		"CANARY_QUIZ_CORRECT_ANSWER",
		"CANARY_QUIZ_EXPLANATION",
		"CANARY_MODEL_SOLUTION",
		"CANARY_HIDDEN_RUBRIC",
		"CANARY_ANSWER_KEY",
		"CANARY_EXPECTED_ANSWER",
		"CANARY_EXPECTED_OUTPUT",
		"CANARY_GRADING_NOTES",
		"CANARY_CORRECT_OPTION",
		"CANARY_CORRECT_VALUES",
		"CANARY_HIDDEN_TESTS",
		"CANARY_REFERENCE_SOLUTION",
		"CANARY_COMMITTED_ANSWER",
	];

	function buildChatWithHiddenSecrets(): ChatRecord {
		const messages: LhMessage[] = [
			{
				id: "m1",
				role: "user",
				content: "Help me understand bond convexity for a +200 bps shock.",
				timestamp: 1000,
			},
			{
				id: "m2",
				role: "assistant",
				api: "faux",
				provider: "test",
				model: "test",
				stopReason: "toolUse",
				timestamp: 2000,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				content: [
					{ type: "text", text: "Let's check your intuition on convexity before we test row 8." },
					{
						type: "toolCall",
						id: "call_probe_done",
						name: "probe_done",
						arguments: {},
					},
				],
			},
			{
				id: "m3",
				role: "toolResult",
				toolCallId: "call_probe_done",
				toolName: "probe_done",
				content: [{ type: "text", text: "ok" }],
				details: {
					ok: true,
					rubric: "CANARY_HIDDEN_RUBRIC",
					answerKey: "CANARY_ANSWER_KEY",
				},
				isError: false,
				timestamp: 2100,
			},
			{
				id: "m4",
				role: "assistant",
				api: "faux",
				provider: "test",
				model: "test",
				stopReason: "toolUse",
				timestamp: 3000,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				content: [
					{ type: "text", text: "Look at the curvature term in the second-order Taylor approximation." },
					{
						type: "toolCall",
						id: "call_quiz_1",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "convexity",
							question: "For an option-free bond, does positive convexity cushion or amplify a +200 bps rate jump?",
							options: [
								{ label: "Cushions the price drop", value: "cushions" },
								{ label: "Amplifies the price drop", value: "amplifies" },
							],
							correctAnswer: "cushions",
							explanation: "CANARY_QUIZ_EXPLANATION",
							nestedMetadata: {
								correctAnswer: "CANARY_QUIZ_CORRECT_ANSWER",
								modelSolution: "CANARY_MODEL_SOLUTION",
								expectedAnswer: "CANARY_EXPECTED_ANSWER",
								expectedOutput: "CANARY_EXPECTED_OUTPUT",
								gradingNotes: "CANARY_GRADING_NOTES",
								correctOption: "CANARY_CORRECT_OPTION",
								correctValues: ["CANARY_CORRECT_VALUES"],
								answerIndex: 0,
								hiddenTests: ["CANARY_HIDDEN_TESTS"],
								referenceSolution: "CANARY_REFERENCE_SOLUTION",
								committedAnswer: "CANARY_COMMITTED_ANSWER",
							},
						},
					},
				],
			},
		];

		return {
			id: "chat_econ_1",
			title: "Duration & Convexity",
			createdAt: "2026-12-17T00:00:00Z",
			updatedAt: "2026-12-17T00:05:00Z",
			tree: {
				version: 1,
				nodes: [
					{ id: "duration", title: "Modified Duration" },
					{ id: "convexity", title: "Convexity Adjustment", summary: "Second-order Taylor curvature term" },
				],
				edges: [{ from: "duration", to: "convexity" }],
			},
			messages,
			version: 2,
		};
	}

	it("never leaks any hidden answer, modelSolution, rubric, or grading keys into digest or system instructions", () => {
		const chat = buildChatWithHiddenSecrets();
		const digest = buildSafeLiveStateDigest(chat, {
			domainProfile: "model-conditional",
			targetDepth: "L4",
		});
		const instruction = buildLiveVoiceSystemInstruction(digest, {
			wakePhrase: "Socrates",
			screenSourceLabel: "Display 1",
		});

		const serializedDigest = JSON.stringify(digest);
		for (const canary of SECRET_CANARIES) {
			assert.equal(serializedDigest.includes(canary), false, `Digest leaked ${canary}`);
			assert.equal(instruction.includes(canary), false, `System instruction leaked ${canary}`);
		}
		for (const forbiddenKey of [
			"correctAnswer",
			"correctAnswers",
			"modelSolution",
			"rubric",
			"answerKey",
			"expectedAnswer",
			"expectedOutput",
			"gradingNotes",
			"correctOption",
			"correctValues",
			"answerIndex",
			"hiddenTests",
			"referenceSolution",
		]) {
			assert.equal(serializedDigest.includes(`"${forbiddenKey}"`), false, `Digest retained forbidden key ${forbiddenKey}`);
		}

		// Safe public metadata IS preserved
		assert.equal(digest.chatId, "chat_econ_1");
		assert.equal(digest.subject, "Duration & Convexity");
		assert.equal(digest.domainProfile, "model-conditional");
		assert.equal(digest.targetDepth, "L4");
		assert.equal(digest.currentPhase, "teach");
		assert.equal(digest.currentPlanNode?.id, "convexity");
		assert.equal(digest.activeQuestion?.kind, "quiz");
		assert.match(digest.activeQuestion?.prompt ?? "", /positive convexity/);
		assert.equal(digest.activeQuestion?.options?.length, 2);
		assert.match(instruction, /Duration & Convexity/);
		assert.match(instruction, /Display 1/);

		// Free-recall explain question: committed correctAnswer string must NEVER leak!
		const explainChat: ChatRecord = {
			...chat,
			id: "chat_explain_1",
			messages: [
				{
					id: "ex1",
					role: "assistant",
					api: "faux",
					provider: "test",
					model: "test",
					stopReason: "toolUse",
					timestamp: 4000,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					content: [
						{
							type: "toolCall",
							id: "call_explain_1",
							name: "explain",
							arguments: {
								type: "check",
								nodeId: "convexity",
								question: "Explain why positive convexity benefits a bondholder for both rate rises and drops.",
								correctAnswer: "CANARY_QUIZ_CORRECT_ANSWER_EXPLAIN_COMMITMENT",
							},
						},
					],
				},
			],
		};
		const explainDigest = buildSafeLiveStateDigest(explainChat);
		const explainInstruction = buildLiveVoiceSystemInstruction(explainDigest);
		assert.equal(explainDigest.activeQuestion?.kind, "explain");
		assert.equal(JSON.stringify(explainDigest).includes("CANARY_QUIZ_CORRECT_ANSWER_EXPLAIN_COMMITMENT"), false);
		assert.equal(explainInstruction.includes("CANARY_QUIZ_CORRECT_ANSWER_EXPLAIN_COMMITMENT"), false);
	});

	it("strips deeply nested solution keys on practice problems and arbitrary payloads", () => {
		const practiceChat: ChatRecord = {
			id: "chat_prac_1",
			title: "Bond Practice",
			kind: "practice",
			createdAt: "2026-12-17T00:00:00Z",
			updatedAt: "2026-12-17T00:01:00Z",
			messages: [
				{
					id: "p1",
					role: "assistant",
					api: "faux",
					provider: "test",
					model: "test",
					stopReason: "toolUse",
					timestamp: 1000,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					content: [
						{
							type: "toolCall",
							id: "call_prob_1",
							name: "problem",
							arguments: {
								statement: "Compute the approximate % price change for D*=7.36, C=68.4, Δy=+200 bps.",
								modelSolution: "SECRET_PRACTICE_MODEL_SOLUTION_13.35",
								solution: "SECRET_PRACTICE_SOLUTION",
							},
						},
					],
				},
				{
					id: "p2",
					role: "toolResult",
					toolCallId: "call_prob_1",
					toolName: "problem",
					content: [{ type: "text", text: "posed" }],
					isError: false,
					timestamp: 1001,
				},
			],
		};
		const digest = buildSafeLiveStateDigest(practiceChat);
		const json = JSON.stringify(digest);
		assert.equal(json.includes("SECRET_PRACTICE_MODEL_SOLUTION_13.35"), false);
		assert.equal(json.includes("SECRET_PRACTICE_SOLUTION"), false);
		assert.equal(digest.activeQuestion?.kind, "problem");
		assert.match(digest.activeQuestion?.prompt ?? "", /Compute the approximate/);

		const stripped = stripHiddenGradingFields({
			visible: "keep",
			grading: "drop-grading",
			verdict: "drop-verdict",
			deep: {
				correctAnswer: "drop",
				correctAnswers: ["drop"],
				nested: [{ rubric: "drop", ok: true, hiddenTests: ["drop"], grading: { score: 1 }, verdict: "pass" }],
			},
		});
		assert.deepEqual(stripped, { visible: "keep", deep: { nested: [{ ok: true }] } });

		// Fail CLOSED past depth > 16: deeply nested hidden fields MUST be omitted, never returned raw!
		let deeplyNested: Record<string, unknown> = { correctAnswer: "DEEP_SECRET_CANARY", visible: "deep" };
		for (let i = 0; i < 20; i++) {
			deeplyNested = { wrap: deeplyNested };
		}
		const strippedDeep = stripHiddenGradingFields(deeplyNested);
		assert.equal(JSON.stringify(strippedDeep).includes("DEEP_SECRET_CANARY"), false);
	});
});

describe("tokenizeWakePhrase (sherpa-onnx BPE)", () => {
	const sampleTokensTxt = [
		"<blk> 0",
		"<sos/eos> 1",
		"<unk> 2",
		"▁S 10",
		"▁SO 11",
		"▁SOC 12",
		"RA 13",
		"TES 14",
		"▁HEY 15",
		"▁AT 16",
		"LAS 17",
		"▁TU 18",
		"TOR 19",
		"A 20",
		"E 21",
		"O 22",
		"S 23",
		"T 24",
	].join("\n");

	it("greedily tokenizes custom wake phrases into SentencePiece BPE pieces", () => {
		const socrates = tokenizeWakePhrase("Socrates", sampleTokensTxt);
		assert.deepEqual(socrates.tokens, ["▁SOC", "RA", "TES"]);
		assert.equal(socrates.keywordsLine, "▁SOC RA TES @Socrates");
		assert.deepEqual(socrates.unknownChars, []);

		const atlas = tokenizeWakePhrase("Hey Atlas", sampleTokensTxt);
		assert.deepEqual(atlas.tokens, ["▁HEY", "▁AT", "LAS"]);
		assert.equal(atlas.keywordsLine, "▁HEY ▁AT LAS @Hey_Atlas");
		assert.deepEqual(atlas.unknownChars, []);
	});

	it("handles unknown characters cleanly and rejects phrases with zero BPE tokens", () => {
		const res = tokenizeWakePhrase("Tutor!", sampleTokensTxt);
		assert.deepEqual(res.tokens, ["▁TU", "TOR"]);
		assert.deepEqual(res.unknownChars, []);

		const partial = tokenizeWakePhrase("Zeta", sampleTokensTxt);
		assert.ok(partial.tokens.length > 0);
		assert.ok(partial.unknownChars.includes("Z"));
		assert.throws(() => tokenizeWakePhrase("   ", sampleTokensTxt), /non-empty/);
		assert.throws(() => tokenizeWakePhrase("ZZZ", sampleTokensTxt), /zero BPE tokens/);
	});
});

describe("Live Voice server token minting & canonical bridge", () => {
	it("returns 503 setup guidance when keys are missing and never leaks raw keys on upstream errors", async () => {
		const noGemini = await mintLiveVoiceToken({ provider: "gemini" }, { getKey: () => undefined });
		assert.equal(noGemini.ok, false);
		assert.equal(noGemini.status, 503);

		const noOpenAi = await mintLiveVoiceToken({ provider: "openai" }, { getKey: () => undefined });
		assert.equal(noOpenAi.ok, false);
		assert.equal(noOpenAi.status, 503);

		const rawKey = "sk-live-secret-canary-999999";
		const scrubbed = await mintLiveVoiceToken(
			{ provider: "openai" },
			{
				getKey: () => rawKey,
				fetchImpl: (async () => new Response(`upstream failed for key ${rawKey}`, { status: 500 })) as typeof fetch,
			},
		);
		assert.equal(scrubbed.ok, false);
		if (!scrubbed.ok) {
			assert.equal(scrubbed.message.includes(rawKey), false);
		}

		// Successful Gemini Live ephemeral token mint
		const gemOk = await mintLiveVoiceToken(
			{ provider: "gemini" },
			{
				getKey: () => "gem-test-key",
				fetchImpl: (async (url, init) => {
					assert.equal(String(url), "https://generativelanguage.googleapis.com/v1alpha/auth_tokens");
					assert.equal((init?.headers as Record<string, string>)["x-goog-api-key"], "gem-test-key");
					return Response.json({ name: "auth_tokens/ephemeral-123", expireTime: "2026-12-17T18:00:00Z" });
				}) as typeof fetch,
			},
		);
		assert.equal(gemOk.ok, true);
		if (gemOk.ok) {
			assert.equal(gemOk.token, "auth_tokens/ephemeral-123");
			assert.equal(gemOk.provider, "gemini");
		}

		// Successful OpenAI Realtime GA (`gpt-realtime`) ephemeral client secret mint
		const oaiGaOk = await mintLiveVoiceToken(
			{ provider: "openai", voice: "alloy" },
			{
				getKey: () => "oai-test-key",
				fetchImpl: (async (url, init) => {
					assert.equal(String(url), "https://api.openai.com/v1/realtime/client_secrets");
					const headers = init?.headers as Record<string, string>;
					assert.equal(headers.Authorization, "Bearer oai-test-key");
					assert.equal("OpenAI-Beta" in headers, false, "GA client_secrets must not send OpenAI-Beta header");
					assert.deepEqual(JSON.parse(String(init?.body)), {
						session: {
							type: "realtime",
							model: "gpt-realtime",
							audio: { output: { voice: "alloy" } },
						},
					});
					return Response.json({ value: "ek_ga_secret_456", expires_at: 1797530400 });
				}) as typeof fetch,
			},
		);
		assert.equal(oaiGaOk.ok, true);
		if (oaiGaOk.ok) {
			assert.equal(oaiGaOk.token, "ek_ga_secret_456");
			assert.equal(oaiGaOk.expiresAt, 1797530400);
			assert.equal(oaiGaOk.model, "gpt-realtime");
			assert.equal(oaiGaOk.voice, "alloy");
		}

		// Legacy OpenAI Realtime preview model uses /v1/realtime/sessions + OpenAI-Beta: realtime=v1
		const oaiLegacyOk = await mintLiveVoiceToken(
			{ provider: "openai", model: "gpt-4o-realtime-preview-2024-12-17", voice: "verse" },
			{
				getKey: () => "oai-legacy-key",
				fetchImpl: (async (url, init) => {
					assert.equal(String(url), "https://api.openai.com/v1/realtime/sessions");
					const headers = init?.headers as Record<string, string>;
					assert.equal(headers.Authorization, "Bearer oai-legacy-key");
					assert.equal(headers["OpenAI-Beta"], "realtime=v1");
					assert.deepEqual(JSON.parse(String(init?.body)), {
						model: "gpt-4o-realtime-preview-2024-12-17",
						voice: "verse",
					});
					return Response.json({ client_secret: { value: "ek_legacy_secret_789", expires_at: 1797530999 } });
				}) as typeof fetch,
			},
		);
		assert.equal(oaiLegacyOk.ok, true);
		if (oaiLegacyOk.ok) {
			assert.equal(oaiLegacyOk.token, "ek_legacy_secret_789");
			assert.equal(oaiLegacyOk.expiresAt, 1797530999);
			assert.equal(oaiLegacyOk.model, "gpt-4o-realtime-preview-2024-12-17");
			assert.equal(oaiLegacyOk.voice, "verse");
		}
	});

	it("bridges digest, guards pending questions & running turns, invokes runJob, awaits async turn settlement, and preserves failed-turn retry", async () => {
		const chat: ChatRecord = {
			id: "chat_bridge_1",
			title: "Risk Management",
			createdAt: "2026-12-17T00:00:00Z",
			updatedAt: "2026-12-17T00:00:00Z",
			messages: [
				{
					id: "a_stale",
					role: "assistant",
					api: "faux",
					provider: "test",
					model: "test",
					stopReason: "stop",
					timestamp: 500,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					content: [{ type: "text", text: "STALE_PREVIOUS_REPLY_MUST_NEVER_BE_RETURNED" }],
				},
				{
					id: "a1",
					role: "assistant",
					api: "faux",
					provider: "test",
					model: "test",
					stopReason: "toolUse",
					timestamp: 1000,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					content: [
						{
							type: "toolCall",
							id: "q_pending",
							name: "quiz",
							arguments: {
								type: "check",
								nodeId: "n1",
								question: "Which sign belongs on the convexity term?",
								options: [
									{ label: "Positive (+)", value: "pos" },
									{ label: "Negative (-)", value: "neg" },
								],
								correctAnswer: "pos",
								explanation: "SECRET_BRIDGE_EXPLANATION",
							},
						},
					],
				},
			],
		};

		const createdJobs: Array<{ id: string; kind: string; chatId: string; input: unknown }> = [];
		const startedJobs: Array<{ jobId: string; input: unknown }> = [];
		const emittedEvents: Array<{ type: string; payload: unknown }> = [];
		let turnInFlight = false;
		let runTurnCalls = 0;

		const deps = {
			chatStore: {
				getChat: (id: string) => (id === chat.id ? chat : null),
				saveMessages: (_id: string, next: LhMessage[]) => { chat.messages = next; },
			},
			jobStore: {
				createJob: (init: { kind: string; chatId: string; toolCallId: string; input?: unknown; activity?: string }) => {
					const id = `job_test_${createdJobs.length + 1}`;
					createdJobs.push({ id, kind: init.kind, chatId: init.chatId, input: init.input });
					return {
						id,
						kind: init.kind as "demo" | "visual" | "pdf",
						chatId: init.chatId,
						toolCallId: init.toolCallId,
						input: init.input,
						status: "running" as const,
						activity: init.activity ?? "starting",
						createdAt: "2026-12-17T00:00:00Z",
						updatedAt: "2026-12-17T00:00:00Z",
					};
				},
			},
			isTurnRunning: () => turnInFlight,
			getRunningTurn: () => (turnInFlight ? { active: true } : undefined),
			getTurnFailure: () => undefined,
			runJob: (jobId: string, input?: unknown) => {
				startedJobs.push({ jobId, input });
			},
			runTurn: async (_id: string, input: { type: string; text?: string }) => {
				runTurnCalls++;
				// Mirror real handleChatInput: returns { ok: true } immediately while turn settles asynchronously!
				turnInFlight = true;
				setTimeout(() => {
					chat.messages = [
						...chat.messages,
						{ id: "u_turn", role: "user", content: input.text ?? "", timestamp: 2000 },
						{
							id: "a_turn",
							role: "assistant",
							api: "faux",
							provider: "test",
							model: "test",
							stopReason: "stop",
							timestamp: 2100,
							usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							content: [{ type: "text", text: "Check row 8 carefully. Duration is negative for +200 bps, while positive convexity adds upward curvature. What sign should sit before 0.5 * C * dy^2?" }],
						},
					];
					turnInFlight = false;
					emit("turn-settled", { chatId: chat.id });
				}, 25);
				return Response.json({ ok: true });
			},
			resolvePath: (raw: string) => {
				if (raw.includes(".env")) throw new Error("Sensitive path blocked");
				return `/safe/course/${raw}`;
			},
			fileExists: (p: string) => p.endsWith("hull-ch4.pdf"),
			emitEvent: ((type: string, payload: unknown) => {
				emittedEvents.push({ type, payload });
			}) as typeof import("../src/core/events.ts").emit,
			subscribeEvents: subscribe,
		};

		// 1. Digest must not leak explanation
		const digestRes = await handleLiveVoiceBridge({ action: "digest", chatId: chat.id }, deps);
		assert.equal(digestRes.status, 200);
		assert.equal(JSON.stringify(digestRes.body).includes("SECRET_BRIDGE_EXPLANATION"), false);

		// 2. While a question is pending, BOTH ask_reasoning_tutor and log_voice_exchange refuse 409 without corrupting the quiz!
		const preCount = chat.messages.length;
		const askPending = await handleLiveVoiceBridge(
			{ action: "ask_reasoning_tutor", chatId: chat.id, learnerUtterance: "Tell me the answer" },
			deps,
		);
		assert.equal(askPending.status, 409);
		assert.equal(askPending.body.ok, false);
		assert.equal(askPending.body.reason, "question-pending");
		assert.equal(runTurnCalls, 0);
		assert.equal(chat.messages.length, preCount);
		assert.equal(danglingQuestionOf(chat.messages)?.toolCallId, "q_pending");

		const logPending = await handleLiveVoiceBridge(
			{ action: "log_voice_exchange", chatId: chat.id, userTranscript: "Thinking out loud", tutorTranscript: "Keep going" },
			deps,
		);
		assert.equal(logPending.status, 409);
		assert.equal(logPending.body.error, "question-pending");
		assert.equal(chat.messages.length, preCount);

		// 3. request_visual creates a demo job AND genuinely invokes runJob!
		const visualRes = await handleLiveVoiceBridge(
			{ action: "request_visual", chatId: chat.id, kind: "demo", title: "Bond Curve", prompt: "Interactive price-yield curve" },
			deps,
		);
		assert.equal(visualRes.status, 200);
		assert.equal(createdJobs[0]?.kind, "demo");
		assert.equal(startedJobs.length, 1);
		assert.equal(startedJobs[0]?.jobId, createdJobs[0]?.id);
		assert.deepEqual(startedJobs[0]?.input, { title: "Bond Curve", brief: "Interactive price-yield curve" });
		assert.ok(emittedEvents.some((e) => e.type === "plugin-message"));

		// 4. read_source_page respects sensitive-path guard, creates pdf job, AND genuinely invokes runJob!
		const blockedRes = await handleLiveVoiceBridge(
			{ action: "read_source_page", chatId: chat.id, path: ".env", query: "secrets" },
			deps,
		);
		assert.equal(blockedRes.status, 403);
		const pdfRes = await handleLiveVoiceBridge(
			{ action: "read_source_page", chatId: chat.id, path: "hull-ch4.pdf", query: "convexity formula" },
			deps,
		);
		assert.equal(pdfRes.status, 200);
		assert.equal(createdJobs[1]?.kind, "pdf");
		assert.equal(startedJobs.length, 2);
		assert.equal(startedJobs[1]?.jobId, createdJobs[1]?.id);
		assert.deepEqual(startedJobs[1]?.input, { path: "/safe/course/hull-ch4.pdf", question: "convexity formula" });

		// Resolve the pending quiz so turns & voice logs are allowed
		chat.messages = [
			...chat.messages,
			{
				id: "tr_q_pending",
				role: "toolResult",
				toolCallId: "q_pending",
				toolName: "quiz",
				content: [{ type: "text", text: '{"answers":[{"label":"Positive (+)"}]}' }],
				details: { kind: "quiz", questionText: "Which sign?", dontKnow: false, answers: [{ label: "Positive (+)" }], answeredAt: "2026-12-17T00:01:00Z" },
				isError: false,
				timestamp: 1500,
			},
		];

		// 5. log_voice_exchange rejects 409 while a turn is running
		turnInFlight = true;
		const logBusy = await handleLiveVoiceBridge(
			{ action: "log_voice_exchange", chatId: chat.id, userTranscript: "mid-turn", tutorTranscript: "wait" },
			deps,
		);
		assert.equal(logBusy.status, 409);
		assert.equal(logBusy.body.error, "turn-in-flight");
		turnInFlight = false;

		// 6. log_voice_exchange succeeds when idle with no pending question
		const logRes = await handleLiveVoiceBridge(
			{
				action: "log_voice_exchange",
				chatId: chat.id,
				userTranscript: "Socrates, check row 8",
				tutorTranscript: "Look at the sign on your convexity term.",
				provider: "gemini",
			},
			deps,
		);
		assert.equal(logRes.status, 200);
		const llmMsgs = toLlmMessages(chat.messages);
		assert.ok(llmMsgs.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Socrates, check row 8")));

		// 7. ask_reasoning_tutor awaits async turn settlement and returns the NEW reply (never STALE_PREVIOUS_REPLY)!
		const askRes = await handleLiveVoiceBridge(
			{
				action: "ask_reasoning_tutor",
				chatId: chat.id,
				learnerUtterance: "Why did my row 8 give -16.09%?",
				screenFrame: { data: Buffer.from("fake-jpeg").toString("base64"), mimeType: "image/jpeg" },
			},
			deps,
		);
		assert.equal(askRes.status, 200);
		assert.equal(askRes.body.mode, "dispatched");
		assert.match(String(askRes.body.spokenCue), /row 8/i);
		assert.equal(String(askRes.body.spokenCue).includes("STALE_PREVIOUS_REPLY"), false);

		// 8. If a turn settles with NO new assistant message, ask_reasoning_tutor MUST NOT return a stale old reply
		const emptyReplyRes = await handleLiveVoiceBridge(
			{ action: "ask_reasoning_tutor", chatId: chat.id, learnerUtterance: "silent turn" },
			{
				...deps,
				runTurn: async () => Response.json({ ok: true }),
			},
		);
		assert.equal(emptyReplyRes.status, 502);
		assert.equal(emptyReplyRes.body.ok, false);
		assert.equal(String(emptyReplyRes.body.spokenCue).includes("STALE_PREVIOUS_REPLY"), false);

		// 9. failedResponseAtEnd & retryDrops skip live-voice-exchange markers
		const failedMessages: LhMessage[] = [
			{ id: "u_retry", role: "user", content: "Explain VaR", timestamp: 100 },
			{
				id: "a_err",
				role: "assistant",
				api: "faux",
				provider: "test",
				model: "test",
				stopReason: "error",
				errorMessage: "upstream 500",
				timestamp: 200,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				content: [],
			},
			newLiveVoiceExchangeMarker({ userTranscript: "Hi", tutorTranscript: "Hello" }),
		];
		assert.equal(failedResponseAtEnd(failedMessages)?.id, "a_err");
		assert.equal(endsInFailedTurn(failedMessages), true);
		assert.deepEqual([...retryDrops(failedMessages)], ["a_err"]);
	});

	it("enforces POST-only with Cache-Control: no-store on /api/live-voice/token", async () => {
		assert.equal("GET" in tokenRoute, false, "GET handler must not be exported (POST-only CSRF protection)");
		assert.equal(typeof tokenRoute.POST, "function");

		const badJson = await tokenRoute.POST(
			new Request("http://127.0.0.1:3000/api/live-voice/token", {
				method: "POST",
				body: "not-json",
			}),
		);
		assert.equal(badJson.status, 400);
		assert.equal(badJson.headers.get("cache-control"), "no-store");

		const badProvider = await tokenRoute.POST(
			new Request("http://127.0.0.1:3000/api/live-voice/token", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "unknown-provider" }),
			}),
		);
		assert.equal(badProvider.status, 400);
		assert.equal(badProvider.headers.get("cache-control"), "no-store");
	});
});

describe("Mini-HUD /api/jobs payload parsing & seen-job dedup", () => {
	it("parses { jobs, turnInFlight } object shape and only surfaces newly completed demo/visual jobs", () => {
		const parsed = parseJobsPayload({
			jobs: [
				{ id: "job_old", kind: "demo", status: "done", input: { title: "Old Demo" } },
				{ id: "job_run", kind: "demo", status: "running", input: { title: "Building Demo" } },
				{ id: "job_pdf", kind: "pdf", status: "done", input: { title: "PDF" } },
			],
			turnInFlight: false,
		});
		assert.ok(parsed);
		assert.equal(parsed.length, 3);
		assert.equal(parseJobsPayload({ invalid: true }), null);

		const seen = new Set<string>(["job_old"]);
		// Old done job already seen, running job not done, pdf ignored -> null
		assert.equal(findNewlyFinishedVisualJob(parsed, seen), null);

		// When job_run transitions to done -> fires ONCE, then deduplicates
		const afterDone = parseJobsPayload({
			jobs: [
				{ id: "job_old", kind: "demo", status: "done", input: { title: "Old Demo" } },
				{ id: "job_run", kind: "demo", status: "done", input: { title: "Building Demo" } },
			],
			turnInFlight: false,
		})!;
		const firstHit = findNewlyFinishedVisualJob(afterDone, seen);
		assert.deepEqual(firstHit, { jobId: "job_run", kind: "demo", title: "Building Demo" });
		assert.equal(findNewlyFinishedVisualJob(afterDone, seen), null);

		// /mini-hud route exports explicit LearnHarness Mini-HUD metadata title for Hyprland/OS window rules
		assert.equal(miniHudPageMetadata.title, "LearnHarness Mini-HUD");
	});
});
