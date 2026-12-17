"use strict";
/**
 * Isolated offline wake-word child process.
 * This is the ONLY Electron-side module that loads `sherpa-onnx-node` (KeywordSpotter).
 * Mirrors src/server/local-stt/worker.cjs process-isolation discipline.
 */
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SAMPLE_RATE = 16_000;
const SENTENCEPIECE_PREFIX = "\u2581";
const TEST_FRAME_SAMPLES = 1280; // 80ms @ 16 kHz
const TEST_HOP_SAMPLES = 640; // 40ms @ 16 kHz

let sherpaModule = null;
let sherpaChecked = false;
let sherpaLoadError = null;
let spotter = null;
let stream = null;
let activeMode = "idle"; // "idle" | "sherpa-kws" | "test-fixture"
let activePhrase = "Socrates";
let activeModelDir = null;
let activeScore = 1.5;
let activeThreshold = 0.25;
let tempKeywordsFile = null;
let testDetector = null;

function loadSherpa() {
	if (!sherpaChecked) {
		sherpaChecked = true;
		try {
			sherpaModule = require("sherpa-onnx-node");
		} catch (err) {
			sherpaLoadError = err instanceof Error ? err.message : String(err);
			sherpaModule = null;
		}
	}
	return sherpaModule;
}

function sherpaInfo() {
	const mod = loadSherpa();
	return {
		sherpaAvailable: typeof mod?.KeywordSpotter === "function",
		sherpaVersion: typeof mod?.version === "string" ? mod.version : null,
		onnxruntimeVersion: typeof mod?.onnxruntimeVersion === "string" ? mod.onnxruntimeVersion : null,
		...(sherpaLoadError ? { sherpaError: sherpaLoadError } : {}),
	};
}

function pcm16ToFloat32(pcm) {
	let bytes;
	if (pcm instanceof Int16Array) {
		const out = new Float32Array(pcm.length);
		for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
		return out;
	}
	if (pcm instanceof Uint8Array || Buffer.isBuffer(pcm)) {
		bytes = pcm;
	} else if (pcm && typeof pcm === "object" && ArrayBuffer.isView(pcm)) {
		bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
	} else if (pcm instanceof ArrayBuffer) {
		bytes = new Uint8Array(pcm);
	} else if (pcm && typeof pcm === "object" && Array.isArray(pcm.data)) {
		bytes = Uint8Array.from(pcm.data);
	} else {
		throw new Error("Unsupported PCM payload");
	}
	const samples = Math.floor(bytes.byteLength / 2);
	const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2);
	const out = new Float32Array(samples);
	for (let i = 0; i < samples; i++) {
		out[i] = view.getInt16(i * 2, true) / 32768;
	}
	return out;
}

/** Mirror of src/core/live-voice.ts tokenizeWakePhrase for standalone CJS worker use. */
function tokenizeWakePhrase(phrase, tokensText) {
	const cleaned = typeof phrase === "string" ? phrase.replace(/\s+/g, " ").trim() : "";
	if (!cleaned) throw new Error("Wake phrase must be non-empty.");
	const vocab = new Set();
	let usesSentencePiece = false;
	let upperCount = 0;
	let lowerCount = 0;
	for (const rawLine of tokensText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const token = line.split(/\s+/)[0];
		if (!token || (token.startsWith("<") && token.endsWith(">"))) continue;
		vocab.add(token);
		if (token.startsWith(SENTENCEPIECE_PREFIX)) usesSentencePiece = true;
		const letters = token.replace(/[^A-Za-z]/g, "");
		if (letters.length > 0) {
			if (letters === letters.toUpperCase()) upperCount++;
			else if (letters === letters.toLowerCase()) lowerCount++;
		}
	}
	if (vocab.size === 0) throw new Error("tokens.txt contains no usable tokens.");
	const preferUpper = upperCount > lowerCount;
	const words = cleaned.replace(/[^\p{L}\p{N}' -]+/gu, " ").trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) throw new Error("Wake phrase must contain at least one word.");

	const matchSegment = (segment) => {
		const matched = [];
		let pos = 0;
		while (pos < segment.length) {
			let found = null;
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
			const ch = segment[pos];
			const alt = ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase();
			if (vocab.has(alt)) matched.push(alt);
			pos++;
		}
		return matched;
	};

	const tokens = [];
	for (const rawWord of words) {
		const cased = preferUpper ? rawWord.toUpperCase() : rawWord.toLowerCase();
		const target = usesSentencePiece ? `${SENTENCEPIECE_PREFIX}${cased}` : cased;
		let matched = matchSegment(target);
		if (usesSentencePiece && matched.length === 0) matched = matchSegment(cased);
		if (matched.length === 0) {
			const altCased = preferUpper ? rawWord.toLowerCase() : rawWord.toUpperCase();
			const altTarget = usesSentencePiece ? `${SENTENCEPIECE_PREFIX}${altCased}` : altCased;
			matched = matchSegment(altTarget);
			if (usesSentencePiece && matched.length === 0) matched = matchSegment(altCased);
		}
		tokens.push(...matched);
	}
	return {
		phrase: cleaned,
		tokens,
		keywordsLine: tokens.length > 0 ? `${tokens.join(" ")} @${cleaned}` : `@${cleaned}`,
	};
}

function resolveKwsModelFiles(modelDir) {
	if (!modelDir || typeof modelDir !== "string") return null;
	try {
		const entries = fs.readdirSync(modelDir);
		const pick = (prefix) =>
			entries.find((name) => name.startsWith(prefix) && name.endsWith(".int8.onnx")) ||
			entries.find((name) => name.startsWith(prefix) && name.endsWith(".onnx"));
		const encoder = pick("encoder");
		const decoder = pick("decoder");
		const joiner = pick("joiner");
		const tokens = entries.includes("tokens.txt") ? "tokens.txt" : null;
		if (!encoder || !decoder || !joiner || !tokens) return null;
		return {
			encoder: path.join(modelDir, encoder),
			decoder: path.join(modelDir, decoder),
			joiner: path.join(modelDir, joiner),
			tokens: path.join(modelDir, tokens),
		};
	} catch {
		return null;
	}
}

function cleanupTempKeywords() {
	if (!tempKeywordsFile) return;
	try {
		fs.rmSync(tempKeywordsFile, { force: true });
	} catch {
		/* best effort */
	}
	tempKeywordsFile = null;
}

/**
 * Deterministic 3-syllable frequency signature derived purely from a wake phrase
 * (used ONLY in explicit offline self-test mode when `LH_WAKE_WORD_TEST_MODE=1`).
 */
function phraseAcousticFrequencies(phrase) {
	const normalized = String(phrase || "socrates").trim().toLowerCase().replace(/\s+/g, " ");
	const digest = createHash("sha256").update(`lh-kws-fixture:${normalized}`).digest();
	// Choose 3 distinct speech-band frequencies (500–2300 Hz, spaced cleanly apart).
	const base0 = 520 + (digest[0] % 8) * 60; // 520..940 Hz
	const base1 = 1120 + (digest[1] % 8) * 65; // 1120..1575 Hz
	const base2 = 1760 + (digest[2] % 8) * 70; // 1760..2250 Hz
	return [base0, base1, base2];
}

function goertzelPower(samples, offset, length, freqHz) {
	const k = Math.round((length * freqHz) / SAMPLE_RATE);
	const omega = (2 * Math.PI * k) / length;
	const coeff = 2 * Math.cos(omega);
	let s0 = 0;
	let s1 = 0;
	let s2 = 0;
	for (let i = 0; i < length; i++) {
		s0 = samples[offset + i] + coeff * s1 - s2;
		s2 = s1;
		s1 = s0;
	}
	return Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2) / (length * length);
}

function createTestFixtureDetector(phrase) {
	const freqs = phraseAcousticFrequencies(phrase);
	let residual = new Float32Array(0);
	let stage = 0;
	let framesSinceMatch = 0;
	let cooldownFrames = 0;

	return {
		phrase,
		freqs,
		feed(samples) {
			const combined = new Float32Array(residual.length + samples.length);
			combined.set(residual, 0);
			combined.set(samples, residual.length);
			const detections = [];
			let pos = 0;

			while (pos + TEST_FRAME_SAMPLES <= combined.length) {
				if (cooldownFrames > 0) {
					cooldownFrames--;
					pos += TEST_HOP_SAMPLES;
					continue;
				}
				// Compute total RMS energy of the frame.
				let totalEnergy = 0;
				for (let i = 0; i < TEST_FRAME_SAMPLES; i++) {
					const s = combined[pos + i];
					totalEnergy += s * s;
				}
				const meanEnergy = totalEnergy / TEST_FRAME_SAMPLES;

				if (meanEnergy < 0.002) {
					framesSinceMatch++;
					if (framesSinceMatch > 10) stage = 0;
					pos += TEST_HOP_SAMPLES;
					continue;
				}

				const targetFreq = freqs[stage];
				const targetPower = goertzelPower(combined, pos, TEST_FRAME_SAMPLES, targetFreq);
				const otherPowers = freqs
					.filter((_, idx) => idx !== stage)
					.map((f) => goertzelPower(combined, pos, TEST_FRAME_SAMPLES, f));
				const maxOther = Math.max(...otherPowers, 1e-9);
				// A pure-tone formant segment puts ~0.25 of mean square energy into its Goertzel bin.
				const dominance = targetPower / Math.max(meanEnergy, 1e-9);

				if (dominance > 0.12 && targetPower > maxOther * 4) {
					stage++;
					framesSinceMatch = 0;
					if (stage >= freqs.length) {
						detections.push({ keyword: phrase, timestamp: Date.now() });
						stage = 0;
						cooldownFrames = 8;
					}
				} else {
					framesSinceMatch++;
					if (framesSinceMatch > 12) stage = 0;
				}

				pos += TEST_HOP_SAMPLES;
			}

			residual = combined.subarray(pos);
			return detections;
		},
		reset() {
			residual = new Float32Array(0);
			stage = 0;
			framesSinceMatch = 0;
			cooldownFrames = 0;
		},
	};
}

function initSherpaSpotter(modelDir, wakePhrase, score, threshold) {
	const files = resolveKwsModelFiles(modelDir);
	if (!files) return null;
	const sherpa = loadSherpa();
	if (!sherpa || typeof sherpa.KeywordSpotter !== "function") {
		throw new Error("sherpa-onnx-node KeywordSpotter is unavailable.");
	}
	const tokensText = fs.readFileSync(files.tokens, "utf8");
	const tokenized = tokenizeWakePhrase(wakePhrase, tokensText);
	cleanupTempKeywords();
	tempKeywordsFile = path.join(os.tmpdir(), `lh-kws-${process.pid}-${Date.now()}.txt`);
	fs.writeFileSync(tempKeywordsFile, `${tokenized.keywordsLine}\n`, { encoding: "utf8", mode: 0o600 });

	spotter = new sherpa.KeywordSpotter({
		featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
		modelConfig: {
			transducer: {
				encoder: files.encoder,
				decoder: files.decoder,
				joiner: files.joiner,
			},
			tokens: files.tokens,
			numThreads: 1,
			provider: "cpu",
			debug: 0,
		},
		keywordsFile: tempKeywordsFile,
		keywordsScore: score,
		keywordsThreshold: threshold,
	});
	stream = spotter.createStream();
	activeMode = "sherpa-kws";
	testDetector = null;
	return { mode: activeMode, keywordsLine: tokenized.keywordsLine };
}

function handleInit(message) {
	activePhrase = typeof message.wakePhrase === "string" && message.wakePhrase.trim() ? message.wakePhrase.trim() : "Socrates";
	activeModelDir = typeof message.modelDir === "string" && message.modelDir.trim() ? message.modelDir.trim() : null;
	activeScore = typeof message.score === "number" && Number.isFinite(message.score) ? message.score : 1.5;
	activeThreshold = typeof message.threshold === "number" && Number.isFinite(message.threshold) ? message.threshold : 0.25;

	const info = sherpaInfo();
	const realInit = activeModelDir ? initSherpaSpotter(activeModelDir, activePhrase, activeScore, activeThreshold) : null;
	if (realInit) {
		return {
			ok: true,
			...info,
			mode: realInit.mode,
			wakePhrase: activePhrase,
			keywordsLine: realInit.keywordsLine,
		};
	}

	if (process.env.LH_WAKE_WORD_TEST_MODE === "1" && typeof message.testFixturePhrase === "string" && message.testFixturePhrase.trim()) {
		activePhrase = message.testFixturePhrase.trim();
		spotter = null;
		stream = null;
		cleanupTempKeywords();
		testDetector = createTestFixtureDetector(activePhrase);
		activeMode = "test-fixture";
		return {
			ok: true,
			...info,
			mode: activeMode,
			wakePhrase: activePhrase,
			testFrequencies: testDetector.freqs,
		};
	}

	spotter = null;
	stream = null;
	testDetector = null;
	cleanupTempKeywords();
	activeMode = "idle";
	return {
		ok: false,
		...info,
		mode: activeMode,
		wakePhrase: activePhrase,
		error: "Offline KWS model is not installed under dictation/models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.",
	};
}

function handleSetPhrase(message) {
	const nextPhrase = typeof message.wakePhrase === "string" && message.wakePhrase.trim() ? message.wakePhrase.trim() : "";
	if (!nextPhrase) throw new Error("Wake phrase must be non-empty.");
	activePhrase = nextPhrase;

	if (activeMode === "sherpa-kws" && activeModelDir) {
		const res = initSherpaSpotter(activeModelDir, activePhrase, activeScore, activeThreshold);
		return { ok: true, mode: activeMode, wakePhrase: activePhrase, keywordsLine: res?.keywordsLine };
	}
	if (activeMode === "test-fixture" && process.env.LH_WAKE_WORD_TEST_MODE === "1") {
		testDetector = createTestFixtureDetector(activePhrase);
		return { ok: true, mode: activeMode, wakePhrase: activePhrase, testFrequencies: testDetector.freqs };
	}
	return { ok: true, mode: activeMode, wakePhrase: activePhrase };
}

function handleAudio(message) {
	if (activeMode === "idle") return;
	const samples = pcm16ToFloat32(message.pcm);
	if (samples.length === 0) return;

	if (activeMode === "sherpa-kws" && spotter && stream) {
		stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
		while (spotter.isReady(stream)) {
			spotter.decode(stream);
			const result = spotter.getResult(stream);
			const keyword = typeof result?.keyword === "string" ? result.keyword.trim() : "";
			if (keyword) {
				spotter.reset(stream);
				send({ type: "detected", keyword, timestamp: Date.now() });
			}
		}
		return;
	}

	if (activeMode === "test-fixture" && testDetector) {
		const hits = testDetector.feed(samples);
		for (const hit of hits) {
			send({ type: "detected", keyword: hit.keyword, timestamp: hit.timestamp });
		}
	}
}

function send(message) {
	if (process.connected) {
		process.send(message, (error) => {
			if (error) process.exit(1);
		});
	}
}

if (require.main === module) {
	process.on("message", (message) => {
		if (!message || typeof message !== "object") return;
		const { id, type } = message;
		try {
			if (type === "init") {
				send({ id, ...handleInit(message) });
			} else if (type === "set-phrase") {
				send({ id, ...handleSetPhrase(message) });
			} else if (type === "audio") {
				handleAudio(message);
				if (id !== undefined) send({ id, ok: true });
			} else if (type === "probe") {
				send({ id, ok: true, ...sherpaInfo(), mode: activeMode, envKeys: Object.keys(process.env).sort() });
			} else if (type === "stop") {
				cleanupTempKeywords();
				send({ id, ok: true });
				process.exit(0);
			}
		} catch (error) {
			send({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});
	process.on("disconnect", () => {
		cleanupTempKeywords();
		process.exit(0);
	});
	process.on("exit", cleanupTempKeywords);
}

module.exports = {
	SAMPLE_RATE,
	pcm16ToFloat32,
	tokenizeWakePhrase,
	phraseAcousticFrequencies,
	createTestFixtureDetector,
	resolveKwsModelFiles,
};
