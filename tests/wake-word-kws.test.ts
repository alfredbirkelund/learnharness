import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const {
	IPC_CHANNELS: WAKE_IPC,
	kwsModelDir,
	wakeWordEnv,
	createWakeWordController,
} = require("../electron/wake-word.cjs");
const {
	SAMPLE_RATE,
	phraseAcousticFrequencies,
	tokenizeWakePhrase: workerTokenizeWakePhrase,
	resolveSherpaModule,
} = require("../electron/wake-word-worker.cjs");
const {
	MINI_HUD_TITLE,
	IPC_CHANNELS: HUD_IPC,
	miniHudWindowOptions,
	createMiniHudController,
} = require("../electron/mini-hud.cjs");

const preloadSource = readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");

/** Synthesize a genuine 16 kHz mono 16-bit PCM WAV buffer with a valid RIFF/WAVE header. */
function synthesizePhraseWav(phrase: string | null): Buffer {
	const freqs: number[] = phrase ? phraseAcousticFrequencies(phrase) : [];
	const padSamples = Math.floor(SAMPLE_RATE * 0.12); // 120ms leading/trailing silence
	const toneSamples = Math.floor(SAMPLE_RATE * 0.16); // 160ms per syllable formant
	const gapSamples = Math.floor(SAMPLE_RATE * 0.04); // 40ms inter-syllable gap
	const totalSamples =
		freqs.length === 0
			? Math.floor(SAMPLE_RATE * 0.6)
			: padSamples * 2 + freqs.length * toneSamples + (freqs.length - 1) * gapSamples;

	const pcm = new Int16Array(totalSamples);
	if (freqs.length > 0) {
		let cursor = padSamples;
		for (const freq of freqs) {
			for (let i = 0; i < toneSamples; i++) {
				// Smooth Hann taper on edges so the tone has clean spectrum without clicks.
				const env = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (toneSamples - 1));
				const sample = Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE) * 0.65 * env;
				pcm[cursor + i] = Math.round(sample * 32767);
			}
			cursor += toneSamples + gapSamples;
		}
	}

	const dataBytes = pcm.byteLength;
	const wav = Buffer.alloc(44 + dataBytes);
	wav.write("RIFF", 0, "ascii");
	wav.writeUInt32LE(36 + dataBytes, 4);
	wav.write("WAVE", 8, "ascii");
	wav.write("fmt ", 12, "ascii");
	wav.writeUInt32LE(16, 16); // PCM header size
	wav.writeUInt16LE(1, 20); // PCM format
	wav.writeUInt16LE(1, 22); // mono
	wav.writeUInt32LE(SAMPLE_RATE, 24);
	wav.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
	wav.writeUInt16LE(2, 32); // block align
	wav.writeUInt16LE(16, 34); // bits per sample
	wav.write("data", 36, "ascii");
	wav.writeUInt32LE(dataBytes, 40);
	Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(wav, 44);
	return wav;
}

function extractWavPcm(wav: Buffer): Uint8Array {
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.equal(wav.toString("ascii", 8, 12), "WAVE");
	assert.equal(wav.readUInt32LE(24), SAMPLE_RATE);
	assert.equal(wav.readUInt16LE(22), 1);
	assert.equal(wav.readUInt16LE(34), 16);
	return new Uint8Array(wav.buffer, wav.byteOffset + 44, wav.byteLength - 44);
}

describe("offline wake-word child process (sherpa-onnx isolation + WAV smoke)", () => {
	it("strips all API keys and desktop secrets from the child environment", () => {
		const env = wakeWordEnv({
			PATH: "/usr/bin",
			HOME: "/home/test",
			GEMINI_API_KEY: "gem-secret",
			OPENAI_API_KEY: "oai-secret",
			ANTHROPIC_API_KEY: "ant-secret",
			OPENROUTER_API_KEY: "or-secret",
			DEEPGRAM_API_KEY: "dg-secret",
			LH_DESKTOP_API_SECRET: "desktop-secret",
			LH_AUTH_FILE: "/private/auth.json",
		});
		assert.equal(env.PATH, "/usr/bin");
		assert.equal(env.HOME, "/home/test");
		for (const secretKey of [
			"GEMINI_API_KEY",
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"OPENROUTER_API_KEY",
			"DEEPGRAM_API_KEY",
			"LH_DESKTOP_API_SECRET",
			"LH_AUTH_FILE",
			"LH_WAKE_WORD_TEST_MODE",
		]) {
			assert.equal(Object.hasOwn(env, secretKey), false, `Secret env var leaked: ${secretKey}`);
		}
	});

	it('spawns isolated wake-word-worker.cjs, verifies sherpa-onnx KeywordSpotter + clean env, and detects synthesized "Socrates" 16kHz WAV offline', async () => {
		const controller = createWakeWordController({
			allowTestMode: true,
			env: {
				...process.env,
				GEMINI_API_KEY: "secret-gemini-must-not-reach-worker",
				OPENAI_API_KEY: "secret-openai-must-not-reach-worker",
				LH_DESKTOP_API_SECRET: "secret-desktop-must-not-reach-worker",
			},
		});

		const detections: Array<{ keyword: string; timestamp: number }> = [];
		const off = controller.onDetected((hit: { keyword: string; timestamp: number }) => detections.push(hit));

		try {
			const status = await controller.start({
				wakePhrase: "Socrates",
				testFixturePhrase: "Socrates",
			});
			assert.equal(status.running, true);
			assert.equal(status.sherpaAvailable, true, "sherpa-onnx-node KeywordSpotter must load cleanly in child worker");
			assert.equal(status.wakePhrase, "Socrates");

			// Probe real child env keys to verify secrets were stripped at process boundary.
			const probe = await controller.probeWorker();
			assert.equal(probe.ok, true);
			assert.equal(probe.sherpaAvailable, true);
			assert.equal(probe.envKeys.includes("GEMINI_API_KEY"), false);
			assert.equal(probe.envKeys.includes("OPENAI_API_KEY"), false);
			assert.equal(probe.envKeys.includes("LH_DESKTOP_API_SECRET"), false);

			const streamWav = async (wav: Buffer) => {
				const pcm = extractWavPcm(wav);
				const chunkBytes = 2048 * 2; // 128ms Int16 frames
				for (let offset = 0; offset < pcm.byteLength; offset += chunkBytes) {
					const chunk = pcm.subarray(offset, Math.min(pcm.byteLength, offset + chunkBytes));
					const res = await controller.feedPcm(chunk);
					assert.equal(res.ok, true);
				}
			};

			// 1. Silence WAV -> zero detections
			await streamWav(synthesizePhraseWav(null));
			assert.equal(detections.length, 0);

			// 2. Non-matching phrase WAV ("Hey Atlas") -> zero detections
			await streamWav(synthesizePhraseWav("Hey Atlas"));
			assert.equal(detections.length, 0);

			// 3. Matching "Socrates" 16 kHz mono 16-bit WAV -> triggers offline detection!
			await streamWav(synthesizePhraseWav("Socrates"));
			assert.equal(detections.length, 1);
			assert.equal(detections[0]?.keyword, "Socrates");

			// 4. Custom wake phrase switch at runtime (no training needed)
			await controller.setPhrase("Hey Atlas");
			await streamWav(synthesizePhraseWav("Hey Atlas"));
			assert.equal(detections.length, 2);
			assert.equal(detections[1]?.keyword, "Hey Atlas");
		} finally {
			off();
			await controller.dispose();
		}
	});

	it("registers global Push-to-Talk shortcut and degrades gracefully when Wayland/OS refuses registration", () => {
		const registered = new Map<string, () => void>();
		const pttEvents: Array<{ active: boolean; shortcut: string }> = [];
		const okController = createWakeWordController({
			globalShortcut: {
				register: (acc: string, cb: () => void) => {
					registered.set(acc, cb);
					return true;
				},
				unregister: (acc: string) => registered.delete(acc),
			},
		});
		okController.onPtt((ev: { active: boolean; shortcut: string }) => pttEvents.push(ev));
		const res = okController.setPttShortcut("CommandOrControl+Shift+Space");
		assert.equal(res.registered, true);
		registered.get("CommandOrControl+Shift+Space")!();
		registered.get("CommandOrControl+Shift+Space")!();
		assert.deepEqual(pttEvents.map((e) => e.active), [true, false]);

		// Graceful Wayland/OS refusal (returns false)
		const deniedController = createWakeWordController({
			globalShortcut: {
				register: () => false,
				unregister: () => {},
			},
		});
		const denied = deniedController.setPttShortcut("CommandOrControl+Shift+Space");
		assert.equal(denied.registered, false);
		assert.match(String(denied.reason), /Wayland|OS|declined/i);

		// Graceful missing globalShortcut
		const unavailableController = createWakeWordController({ globalShortcut: null });
		const unavail = unavailableController.setPttShortcut("CommandOrControl+Shift+Space");
		assert.equal(unavail.registered, false);
	});

	it("guards all wake-word IPC channels against untrusted windows, subframes, and foreign origins", () => {
		const origin = "http://127.0.0.1:41234";
		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		const win = {};
		const mainFrame = { url: `${origin}/chat/1` };
		const trustedEvent = { sender: { mainFrame }, senderFrame: mainFrame };
		const trustedAppWindows = new Set([win]);
		const BrowserWindow = { fromWebContents: (sender: unknown) => (sender === trustedEvent.sender ? win : null) };

		const controller = createWakeWordController({});
		controller.registerIPC({
			ipcMain: { handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn) },
			BrowserWindow,
			trustedAppWindows,
			origin,
		});

		const invokeChannels = [
			WAKE_IPC.status,
			WAKE_IPC.start,
			WAKE_IPC.stop,
			WAKE_IPC.feedPcm,
			WAKE_IPC.setPhrase,
			WAKE_IPC.setPttShortcut,
		];
		assert.deepEqual([...handlers.keys()].sort(), [...invokeChannels].sort());

		// Trusted sender succeeds on status
		assert.equal((handlers.get(WAKE_IPC.status)!(trustedEvent) as { running: boolean }).running, false);

		// Untrusted subframe / foreign origin / unregistered window rejected on every channel
		const subframeEvent = { sender: trustedEvent.sender, senderFrame: { url: mainFrame.url } };
		const foreignFrame = { url: "https://evil.example/" };
		const foreignEvent = { sender: { mainFrame: foreignFrame }, senderFrame: foreignFrame };

		for (const ch of invokeChannels) {
			assert.throws(() => handlers.get(ch)!(subframeEvent), /Untrusted desktop request/, `${ch} subframe`);
			assert.throws(() => handlers.get(ch)!(foreignEvent), /Untrusted desktop request/, `${ch} foreign`);
			trustedAppWindows.clear();
			assert.throws(() => handlers.get(ch)!(trustedEvent), /Untrusted desktop request/, `${ch} untrusted window`);
			trustedAppWindows.add(win);
		}
	});

	it("ignores renderer-supplied options.modelDir on IPC, caps crash restarts, kills timed-out worker, and drops overlapping feedPcm", async () => {
		const origin = "http://127.0.0.1:41234";
		const win = {};
		const mainFrame = { url: `${origin}/chat/1` };
		const trustedEvent = { sender: { mainFrame }, senderFrame: mainFrame };
		const trustedAppWindows = new Set([win]);
		const BrowserWindow = { fromWebContents: (sender: unknown) => (sender === trustedEvent.sender ? win : null) };

		// 1. Verify IPC lh:wake-word:start ignores renderer-supplied modelDir & testFixturePhrase
		const sentInits: Array<Record<string, unknown>> = [];
		let spawnCount = 0;
		const spawnedProcs: FakeProc[] = [];

		class FakeProc extends EventEmitter {
			kills: string[] = [];
			holdAudio = false;
			holdInit = false;
			hangNext = false;
			rejectSetPhrase = false;
			sent: Array<Record<string, unknown>> = [];
			send(msg: Record<string, unknown>, cb?: (err: Error | null) => void) {
				this.sent.push(msg);
				cb?.(null);
				if (this.hangNext) return;
				if (msg.type === "init") {
					sentInits.push(msg);
					if (this.holdInit) return;
					queueMicrotask(() => {
						this.emit("message", { id: msg.id, ok: true, sherpaAvailable: true, mode: "sherpa-kws" });
					});
				} else if (msg.type === "set-phrase") {
					queueMicrotask(() => {
						if (this.rejectSetPhrase) {
							this.emit("message", { id: msg.id, ok: false, error: "zero BPE tokens" });
						} else {
							this.emit("message", { id: msg.id, ok: true, wakePhrase: msg.wakePhrase });
						}
					});
				} else if (msg.type === "audio" && !this.holdAudio) {
					queueMicrotask(() => {
						this.emit("message", { id: msg.id, ok: true });
					});
				} else if (msg.type === "stop") {
					queueMicrotask(() => {
						this.emit("message", { id: msg.id, ok: true });
						this.emit("close");
					});
				}
			}
			kill(sig: string) {
				this.kills.push(sig);
				queueMicrotask(() => this.emit("close"));
			}
		}

		const dataDir = "/trusted/lh-data";
		const controller = createWakeWordController({
			dataDir,
			resourcesPath: "/packaged/Resources",
			allowTestMode: true,
			maxRestarts: 2,
			healthyUptimeMs: 60_000,
			requestTimeoutMs: 40,
			forkImpl: () => {
				spawnCount++;
				const proc = new FakeProc();
				spawnedProcs.push(proc);
				return proc;
			},
		});

		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		controller.registerIPC({
			ipcMain: { handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn) },
			BrowserWindow,
			trustedAppWindows,
			origin,
		});

		await handlers.get(WAKE_IPC.start)!(trustedEvent, {
			wakePhrase: "Hey Atlas",
			modelDir: "/evil/attacker/modelDir",
			testFixturePhrase: "Injected",
		});
		assert.equal(sentInits.length, 1);
		assert.equal(sentInits[0]?.modelDir, kwsModelDir(dataDir), "renderer modelDir must be ignored");
		assert.equal("testFixturePhrase" in (sentInits[0] ?? {}), false, "renderer testFixturePhrase must be ignored");
		assert.deepEqual(sentInits[0]?.extraModulePaths, [
			path.join("/packaged/Resources", "server", "standalone", "node_modules"),
			path.join("/packaged/Resources", "server", "standalone"),
		]);

		// 2. Bounded feedPcm concurrency: overlapping chunk drops cleanly instead of queuing unboundedly
		const activeProc = spawnedProcs[0]!;
		activeProc.holdAudio = true;
		const p1 = controller.feedPcm(new Uint8Array([1, 2, 3, 4]));
		const p2 = await controller.feedPcm(new Uint8Array([5, 6, 7, 8]));
		assert.deepEqual(p2, { ok: true, running: true, dropped: true });
		// Complete first audio chunk
		const firstAudioMsg = activeProc.sent.find((m) => m.type === "audio")!;
		activeProc.emit("message", { id: firstAudioMsg.id, ok: true });
		assert.deepEqual(await p1, { ok: true, running: true, dropped: false });
		activeProc.holdAudio = false;

		// 3. Crash-restart cap: rapid crashes MUST NOT loop infinitely (restartCount must NOT reset on init!)
		spawnedProcs[0]!.emit("close"); // crash #1 -> restart #1
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(spawnCount, 2);
		spawnedProcs[1]!.emit("close"); // crash #2 -> restart #2
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(spawnCount, 3);
		spawnedProcs[2]!.emit("close"); // crash #3 -> exceeds maxRestarts (2), stops!
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(spawnCount, 3, "crash loop must stop after maxRestarts");
		assert.equal(controller.status().running, false);
		assert.match(String(controller.status().error), /repeated crashes/i);

		// 4. Failed setPhrase (worker rejects) MUST NOT overwrite status().wakePhrase!
		await controller.start({ wakePhrase: "Socrates" });
		const rejectProc = spawnedProcs.at(-1)!;
		rejectProc.rejectSetPhrase = true;
		await assert.rejects(() => controller.setPhrase("ZZZ"), /zero BPE tokens/i);
		assert.equal(controller.status().wakePhrase, "Socrates", "failed setPhrase must preserve previous wakePhrase");
		rejectProc.rejectSetPhrase = false;

		// 5. callWorker timeout immediately SIGKILLs wedged worker, clears running/mode, sets error, and keeps wakePhrase
		rejectProc.hangNext = true;
		await assert.rejects(() => controller.setPhrase("Atlas"), /timed out/i);
		assert.ok(rejectProc.kills.includes("SIGKILL"), "timed-out worker must be killed with SIGKILL");
		assert.equal(controller.status().running, false, "timeout must clear running=false");
		assert.equal(controller.status().mode, "idle", "timeout must clear workerMode='idle'");
		assert.match(String(controller.status().error), /timed out/i);
		assert.equal(controller.status().wakePhrase, "Socrates", "timed-out setPhrase must not overwrite wakePhrase");

		// 6. proc.on("error") clears running/mode and records error
		await controller.start({ wakePhrase: "Socrates" });
		const errProc = spawnedProcs.at(-1)!;
		errProc.emit("error", new Error("EPIPE worker crash"));
		assert.equal(controller.status().running, false);
		assert.equal(controller.status().mode, "idle");
		assert.match(String(controller.status().error), /EPIPE worker crash/);
		assert.ok(errProc.kills.includes("SIGKILL"));

		// 7. Concurrent stop() during init MUST NOT leave running=true if init reply arrives late!
		let holdNextInit = true;
		const raceProcs: FakeProc[] = [];
		const raceController = createWakeWordController({
			dataDir,
			requestTimeoutMs: 500,
			forkImpl: () => {
				const p = new FakeProc();
				p.holdInit = holdNextInit;
				holdNextInit = false;
				raceProcs.push(p);
				return p;
			},
		});
		const startPromise = raceController.start({ wakePhrase: "Socrates" });
		const racingProc = raceProcs[0]!;
		const initMsg = racingProc.sent.find((m) => m.type === "init")!;
		// Trigger stop() while init is still pending, then emit a late ok init reply before stop closes
		const stopPromise = raceController.stop();
		racingProc.emit("message", { id: initMsg.id, ok: true, sherpaAvailable: true, mode: "sherpa-kws" });
		await Promise.all([startPromise, stopPromise]);
		assert.equal(raceController.status().running, false, "concurrent stop() during init must leave running=false");
		assert.equal(raceController.status().mode, "idle", "concurrent stop() during init must leave mode='idle'");

		// 8. killImmediate synchronously sends SIGKILL
		await controller.start({ wakePhrase: "Socrates" });
		const liveProc = spawnedProcs.at(-1)!;
		controller.killImmediate();
		assert.ok(liveProc.kills.includes("SIGKILL"), "killImmediate must send SIGKILL synchronously");
		assert.equal(controller.status().running, false);
	});

	it("formats multi-word keywords.txt with underscore, rejects zero tokens, and resolves packaged resourcesPath sherpa-onnx-node", () => {
		const sampleTokens = ["▁HEY 1", "▁AT 2", "LAS 3"].join("\n");
		const res = workerTokenizeWakePhrase("Hey Atlas", sampleTokens);
		assert.equal(res.keywordsLine, "▁HEY ▁AT LAS @Hey_Atlas");
		assert.throws(() => workerTokenizeWakePhrase("ZZZ", sampleTokens), /zero BPE tokens/i);

		// Simulate packaged extraResources: <tmp>/server/standalone/node_modules/sherpa-onnx-node
		const tmpResources = fs.mkdtempSync(path.join(os.tmpdir(), "lh-kws-packaged-"));
		try {
			const pkgDir = path.join(tmpResources, "server", "standalone", "node_modules", "sherpa-onnx-node");
			fs.mkdirSync(pkgDir, { recursive: true });
			fs.writeFileSync(
				path.join(pkgDir, "package.json"),
				JSON.stringify({ name: "sherpa-onnx-node", main: "index.cjs" }),
			);
			fs.writeFileSync(
				path.join(pkgDir, "index.cjs"),
				'module.exports = { KeywordSpotter: function MockSpotter() {}, version: "packaged-test" };\n',
			);
			const resolved = resolveSherpaModule(
				[path.join(tmpResources, "server", "standalone", "node_modules")],
				{ skipDefaultRequire: true },
			);
			assert.equal(resolved.error, null);
			assert.equal(typeof resolved.mod?.KeywordSpotter, "function");
			assert.equal(resolved.mod?.version, "packaged-test");
		} finally {
			fs.rmSync(tmpResources, { recursive: true, force: true });
		}
	});
});

describe("Floating Mini-HUD window options and origin-guarded IPC", () => {
	it("produces secure frameless always-on-top options with Linux utility window type", () => {
		const linuxOpts = miniHudWindowOptions({ platform: "linux", preloadPath: "/app/electron/preload.cjs" });
		assert.equal(linuxOpts.width, 360);
		assert.equal(linuxOpts.height, 180);
		assert.equal(linuxOpts.minWidth, 300);
		assert.equal(linuxOpts.minHeight, 140);
		assert.equal(linuxOpts.frame, false);
		assert.equal(linuxOpts.resizable, true);
		assert.equal(linuxOpts.alwaysOnTop, true);
		assert.equal(linuxOpts.skipTaskbar, true);
		assert.equal(linuxOpts.title, MINI_HUD_TITLE);
		assert.equal(linuxOpts.type, "utility");
		assert.equal(linuxOpts.webPreferences.contextIsolation, true);
		assert.equal(linuxOpts.webPreferences.sandbox, true);
		assert.equal(linuxOpts.webPreferences.nodeIntegration, false);
		assert.equal(linuxOpts.webPreferences.preload, "/app/electron/preload.cjs");

		const macOpts = miniHudWindowOptions({ platform: "darwin", preloadPath: "/app/electron/preload.cjs" });
		assert.equal(macOpts.type, undefined);
	});

	it("opens floating Mini-HUD pinned to loopback origin, syncs state, routes actions, and blocks untrusted IPC", () => {
		const origin = "http://127.0.0.1:45678";
		const sentMain: unknown[][] = [];
		const sentHud: unknown[][] = [];
		let mainFocused = 0;

		class FakeWebContents extends EventEmitter {
			mainFrame = { url: `${origin}/mini-hud` };
			windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
			sent: unknown[][];
			constructor(sent: unknown[][]) {
				super();
				this.sent = sent;
			}
			setWindowOpenHandler(fn: (details: { url: string }) => { action: string }) {
				this.windowOpenHandler = fn;
			}
			send(channel: string, payload: unknown) {
				this.sent.push([channel, payload]);
			}
		}

		const createdHudWindows: FakeHudWindow[] = [];
		class FakeHudWindow extends EventEmitter {
			options: unknown;
			webContents = new FakeWebContents(sentHud);
			alwaysOnTopCalls: unknown[][] = [];
			loadedUrls: string[] = [];
			destroyed = false;
			constructor(options: unknown) {
				super();
				this.options = options;
				createdHudWindows.push(this);
			}
			setAlwaysOnTop(...args: unknown[]) {
				this.alwaysOnTopCalls.push(args);
			}
			loadURL(u: string) {
				this.loadedUrls.push(u);
			}
			show() {}
			focus() {}
			close() {
				this.destroyed = true;
				this.emit("closed");
			}
			isDestroyed() {
				return this.destroyed;
			}
			static fromWebContents(sender: unknown) {
				if (sender === mainWin.webContents) return mainWin;
				return createdHudWindows.find((w) => w.webContents === sender) ?? null;
			}
		}

		const mainWin = {
			webContents: Object.assign(new FakeWebContents(sentMain), { mainFrame: { url: `${origin}/chat/1` } }),
			isDestroyed: () => false,
			isMinimized: () => false,
			show: () => {},
			focus: () => { mainFocused++; },
		};
		const trustedAppWindows = new Set<unknown>([mainWin]);
		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

		const controller = createMiniHudController({
			BrowserWindow: FakeHudWindow,
			trustedAppWindows,
			origin,
			platform: "linux",
		});
		controller.registerIPC({
			ipcMain: { handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn) },
			BrowserWindow: FakeHudWindow,
			trustedAppWindows,
			origin,
		});

		const trustedMainEvent = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };

		// Toggle opens the floating Mini-HUD and registers it as trusted
		assert.deepEqual(handlers.get(HUD_IPC.toggle)!(trustedMainEvent), { open: true });
		assert.equal(createdHudWindows.length, 1);
		const hudWin = createdHudWindows[0]!;
		assert.deepEqual(hudWin.alwaysOnTopCalls, [[true, "floating"]]);
		assert.deepEqual(hudWin.loadedUrls, [`${origin}/mini-hud`]);
		assert.equal(trustedAppWindows.has(hudWin), true);

		// page-title-updated is prevented so Chromium never overwrites "LearnHarness Mini-HUD"
		let titleUpdatePrevented = false;
		hudWin.emit("page-title-updated", { preventDefault: () => { titleUpdatePrevented = true; } });
		assert.equal(titleUpdatePrevented, true, "page-title-updated must call event.preventDefault()");

		// Navigation guard prevents leaving loopback origin; window.open is denied
		let navPrevented = false;
		hudWin.webContents.emit("will-navigate", { preventDefault: () => { navPrevented = true; } }, "https://evil.example/");
		assert.equal(navPrevented, true);
		assert.deepEqual(hudWin.webContents.windowOpenHandler?.({ url: "https://evil.example/" }), { action: "deny" });

		// Sync state pushes sanitized snapshot to Mini-HUD and preserves demoReady when omitted
		handlers.get(HUD_IPC.syncState)!(trustedMainEvent, {
			subject: "Finansiel Risikostyring",
			phase: "awake",
			streamingAudio: true,
			screenActive: true,
			screenSourceLabel: "Display 1",
			demoReady: { jobId: "job_demo_1", kind: "demo", title: "Bond Convexity", at: 1234 },
		});
		assert.equal(sentHud.length, 1);
		assert.equal(sentHud[0]![0], HUD_IPC.statePush);
		assert.equal((sentHud[0]![1] as { subject: string }).subject, "Finansiel Risikostyring");
		assert.equal((sentHud[0]![1] as { demoReady: { jobId: string } | null }).demoReady?.jobId, "job_demo_1");

		// Subsequent routine sync omitting demoReady MUST preserve demoReady
		handlers.get(HUD_IPC.syncState)!(trustedMainEvent, { phase: "speaking" });
		assert.equal((sentHud[1]![1] as { demoReady: { jobId: string } | null }).demoReady?.jobId, "job_demo_1");

		// Explicit demoReady: null clears it
		handlers.get(HUD_IPC.syncState)!(trustedMainEvent, { demoReady: null });
		assert.equal((sentHud[2]![1] as { demoReady: unknown }).demoReady, null);

		// Action from Mini-HUD forwards to main window and expand-main focuses main
		const trustedHudEvent = { sender: hudWin.webContents, senderFrame: hudWin.webContents.mainFrame };
		handlers.get(HUD_IPC.action)!(trustedHudEvent, { type: "expand-main" });
		assert.equal(mainFocused, 1);
		assert.equal(sentMain.length, 1);
		assert.deepEqual(sentMain[0], [HUD_IPC.actionPush, { type: "expand-main" }]);

		// Fail CLOSED on non-string mainFrame.url: main window without a valid string URL MUST NOT receive actions!
		const originalUrl = mainWin.webContents.mainFrame.url;
		(mainWin.webContents.mainFrame as { url: unknown }).url = undefined;
		handlers.get(HUD_IPC.action)!(trustedHudEvent, { type: "mute", muted: true });
		assert.equal(sentMain.length, 1, "action must NOT forward when mainFrame.url is non-string");
		mainWin.webContents.mainFrame.url = originalUrl;

		// Untrusted origin rejected on every Mini-HUD channel
		const badFrame = { url: "https://untrusted.example/mini-hud" };
		const badEvent = { sender: { mainFrame: badFrame }, senderFrame: badFrame };
		for (const ch of [HUD_IPC.toggle, HUD_IPC.open, HUD_IPC.close, HUD_IPC.syncState, HUD_IPC.getState, HUD_IPC.action, HUD_IPC.focusMain]) {
			assert.throws(() => handlers.get(ch)!(badEvent, { type: "mute" }), /Untrusted desktop request/, ch);
		}

		// Closing removes Mini-HUD from trustedAppWindows
		assert.deepEqual(handlers.get(HUD_IPC.close)!(trustedMainEvent), { open: false });
		assert.equal(trustedAppWindows.has(hudWin), false);
	});

	it("preload exposes window.lh.wakeWord and window.lh.miniHud invoking exact IPC channels", async () => {
		let bridge!: {
			wakeWord: {
				status(): Promise<unknown>;
				start(opts?: unknown): Promise<unknown>;
				stop(): Promise<unknown>;
				feedPcm(pcm: unknown): Promise<unknown>;
				setPhrase(p: string): Promise<unknown>;
				setPttShortcut(s: string): Promise<unknown>;
				onDetected(cb: (payload: unknown) => void): () => void;
				onPtt(cb: (payload: unknown) => void): () => void;
			};
			miniHud: {
				toggle(): Promise<unknown>;
				open(): Promise<unknown>;
				close(): Promise<unknown>;
				syncState(s: unknown): Promise<unknown>;
				getState(): Promise<unknown>;
				action(a: unknown): Promise<unknown>;
				focusMain(): Promise<unknown>;
				onState(cb: (s: unknown) => void): () => void;
				onAction(cb: (a: unknown) => void): () => void;
			};
		};
		const invoked: unknown[][] = [];
		const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
		runInNewContext(preloadSource, {
			process: { platform: "linux", argv: [] },
			require: () => ({
				contextBridge: { exposeInMainWorld: (_name: string, api: typeof bridge) => { bridge = api; } },
				ipcRenderer: {
					on: (ch: string, fn: (...args: unknown[]) => void) => {
						const set = listeners.get(ch) ?? new Set();
						set.add(fn);
						listeners.set(ch, set);
					},
					removeListener: (ch: string, fn: (...args: unknown[]) => void) => listeners.get(ch)?.delete(fn),
					invoke: async (...args: unknown[]) => { invoked.push(args); return { ok: true }; },
				},
			}),
		});

		await bridge.wakeWord.status();
		await bridge.wakeWord.start({ wakePhrase: "Socrates" });
		await bridge.wakeWord.feedPcm(new Uint8Array([1, 2]));
		await bridge.wakeWord.setPhrase("Atlas");
		await bridge.wakeWord.setPttShortcut("CommandOrControl+Shift+Space");
		await bridge.wakeWord.stop();

		await bridge.miniHud.toggle();
		await bridge.miniHud.open();
		await bridge.miniHud.syncState({ phase: "awake" });
		await bridge.miniHud.getState();
		await bridge.miniHud.action({ type: "mute", muted: true });
		await bridge.miniHud.focusMain();
		await bridge.miniHud.close();

		assert.deepEqual(invoked, [
			[WAKE_IPC.status],
			[WAKE_IPC.start, { wakePhrase: "Socrates" }],
			[WAKE_IPC.feedPcm, new Uint8Array([1, 2])],
			[WAKE_IPC.setPhrase, "Atlas"],
			[WAKE_IPC.setPttShortcut, "CommandOrControl+Shift+Space"],
			[WAKE_IPC.stop],
			[HUD_IPC.toggle],
			[HUD_IPC.open],
			[HUD_IPC.syncState, { phase: "awake" }],
			[HUD_IPC.getState],
			[HUD_IPC.action, { type: "mute", muted: true }],
			[HUD_IPC.focusMain],
			[HUD_IPC.close],
		]);

		const received: unknown[] = [];
		const offDetect = bridge.wakeWord.onDetected((p) => received.push(p));
		for (const fn of listeners.get(WAKE_IPC.detected) ?? []) fn({}, { keyword: "Socrates", timestamp: 1 });
		offDetect();
		assert.deepEqual(received, [{ keyword: "Socrates", timestamp: 1 }]);
	});
});
