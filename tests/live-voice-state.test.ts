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
	newLiveVoiceExchangeMarker,
	stripHiddenGradingFields,
	toLlmMessages,
	tokenizeWakePhrase,
	type ChatRecord,
	type LhMessage,
} from "../src/core/index.ts";
import { handleLiveVoiceBridge, mintLiveVoiceToken } from "../src/server/live-voice.ts";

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

		// "sleep" command also sleeps
		sm.onWakeWordDetected("Socrates");
		const sleepCmd = sm.onTranscriptText("sleep");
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
			deep: {
				correctAnswer: "drop",
				correctAnswers: ["drop"],
				nested: [{ rubric: "drop", ok: true, hiddenTests: ["drop"] }],
			},
		});
		assert.deepEqual(stripped, { visible: "keep", deep: { nested: [{ ok: true }] } });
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
		assert.equal(atlas.keywordsLine, "▁HEY ▁AT LAS @Hey Atlas");
		assert.deepEqual(atlas.unknownChars, []);
	});

	it("handles unknown characters cleanly without throwing", () => {
		const res = tokenizeWakePhrase("Tutor!", sampleTokensTxt);
		assert.deepEqual(res.tokens, ["▁TU", "TOR"]);
		assert.deepEqual(res.unknownChars, []);

		const partial = tokenizeWakePhrase("Zeta", sampleTokensTxt);
		assert.ok(partial.tokens.length > 0);
		assert.ok(partial.unknownChars.includes("Z"));
		assert.throws(() => tokenizeWakePhrase("   ", sampleTokensTxt), /non-empty/);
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

		// Successful OpenAI Realtime ephemeral client secret mint
		const oaiOk = await mintLiveVoiceToken(
			{ provider: "openai", voice: "alloy" },
			{
				getKey: () => "oai-test-key",
				fetchImpl: (async (url, init) => {
					assert.equal(String(url), "https://api.openai.com/v1/realtime/sessions");
					assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer oai-test-key");
					return Response.json({ client_secret: { value: "ek_test_secret_456", expires_at: 1797530400 } });
				}) as typeof fetch,
			},
		);
		assert.equal(oaiOk.ok, true);
		if (oaiOk.ok) {
			assert.equal(oaiOk.token, "ek_test_secret_456");
			assert.equal(oaiOk.voice, "alloy");
		}
	});

	it("bridges digest, ask_reasoning_tutor, request_visual, read_source_page, and log_voice_exchange while preserving dangling questions", async () => {
		const chat: ChatRecord = {
			id: "chat_bridge_1",
			title: "Risk Management",
			createdAt: "2026-12-17T00:00:00Z",
			updatedAt: "2026-12-17T00:00:00Z",
			messages: [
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

		const createdJobs: Array<{ kind: string; chatId: string; input: unknown }> = [];
		const emittedEvents: Array<{ type: string; payload: unknown }> = [];
		const deps = {
			chatStore: {
				getChat: (id: string) => (id === chat.id ? chat : null),
				saveMessages: (_id: string, next: LhMessage[]) => { chat.messages = next; },
			},
			jobStore: {
				createJob: (init: { kind: string; chatId: string; toolCallId: string; input?: unknown; activity?: string }) => {
					createdJobs.push({ kind: init.kind, chatId: init.chatId, input: init.input });
					return {
						id: `job_test_${createdJobs.length}`,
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
			isTurnRunning: () => false,
			runTurn: async (_id: string, input: { type: string; text?: string }) => {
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
				return new Response("ok", { status: 200 });
			},
			resolvePath: (raw: string) => {
				if (raw.includes(".env")) throw new Error("Sensitive path blocked");
				return `/safe/course/${raw}`;
			},
			fileExists: (p: string) => p.endsWith("hull-ch4.pdf"),
			emitEvent: ((type: string, payload: unknown) => {
				emittedEvents.push({ type, payload });
			}) as typeof import("../src/core/events.ts").emit,
		};

		// 1. Digest must not leak explanation
		const digestRes = await handleLiveVoiceBridge({ action: "digest", chatId: chat.id }, deps);
		assert.equal(digestRes.status, 200);
		assert.equal(JSON.stringify(digestRes.body).includes("SECRET_BRIDGE_EXPLANATION"), false);

		// 2. log_voice_exchange appends neutral marker WITHOUT breaking danglingQuestionOf!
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
		assert.equal(danglingQuestionOf(chat.messages)?.toolCallId, "q_pending", "voice exchange marker must stay neutral to pending questions");
		const llmMsgs = toLlmMessages(chat.messages);
		assert.ok(llmMsgs.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Socrates, check row 8")));

		// 3. request_visual creates a demo job and emits plugin-message notification
		const visualRes = await handleLiveVoiceBridge(
			{ action: "request_visual", chatId: chat.id, kind: "demo", title: "Bond Curve", prompt: "Interactive price-yield curve" },
			deps,
		);
		assert.equal(visualRes.status, 200);
		assert.equal(createdJobs[0]?.kind, "demo");
		assert.ok(emittedEvents.some((e) => e.type === "plugin-message"));

		// 4. read_source_page respects sensitive-path guard and queues pdf job on allowed file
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

		// 5. ask_reasoning_tutor dispatches through canonical turn runner and returns concise spoken cue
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

		// Sanity check helper
		const marker = newLiveVoiceExchangeMarker({ userTranscript: "Hi", tutorTranscript: "Hello" });
		assert.equal(marker.customType, "live-voice-exchange");
	});
});
