"use strict";
/**
 * Main-process supervisor for offline sherpa-onnx wake-word detection and optional
 * global Push-to-Talk shortcut.
 *
 * Security & reliability invariants (mirrors src/server/local-stt/runtime.ts):
 *   - Child environment strips ALL API keys, credential paths, and desktop secrets.
 *   - IPC handlers enforce exact trustedAppWindows + trustedSender origin checks.
 *   - Clean SIGKILL teardown on stop / app quit; bounded restart guard on crashes.
 *   - Global shortcut registration degrades gracefully on Wayland/OS refusal.
 */
const { fork } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { trustedSender: defaultTrustedSender } = require("./chatgpt-ipc.cjs");

const KWS_MODEL_ID = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01";
const DEFAULT_WAKE_PHRASE = "Socrates";
const DEFAULT_PTT_SHORTCUT = "CommandOrControl+Shift+Space";
const REQUEST_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 3_000;
const HEALTHY_UPTIME_RESET_MS = 60_000;
const MAX_PCM_CHUNK_BYTES = 16_000 * 2 * 5; // 5s max per IPC chunk

const IPC_CHANNELS = Object.freeze({
	status: "lh:wake-word:status",
	start: "lh:wake-word:start",
	stop: "lh:wake-word:stop",
	feedPcm: "lh:wake-word:feed-pcm",
	setPhrase: "lh:wake-word:set-phrase",
	setPttShortcut: "lh:wake-word:set-ptt-shortcut",
	detected: "lh:wake-word:detected",
	ptt: "lh:wake-word:ptt",
});

/** Allowlisted env vars only — never leak provider keys, auth files, or LH_DESKTOP_API_SECRET. */
function wakeWordEnv(env = process.env, { allowTestMode = false } = {}) {
	const out = {};
	for (const name of [
		"ELECTRON_RUN_AS_NODE",
		"PATH",
		"Path",
		"SystemRoot",
		"TMPDIR",
		"TEMP",
		"TMP",
		"HOME",
		"USERPROFILE",
		"NODE_ENV",
	]) {
		if (env[name] !== undefined) out[name] = env[name];
	}
	if (allowTestMode) {
		out.LH_WAKE_WORD_TEST_MODE = "1";
	}
	return out;
}

function kwsModelDir(dataDir) {
	return path.join(dataDir, "dictation", "models", KWS_MODEL_ID);
}

function isKwsModelInstalled(modelDir) {
	try {
		const entries = fs.readdirSync(modelDir);
		const hasPrefix = (prefix) => entries.some((name) => name.startsWith(prefix) && name.endsWith(".onnx"));
		return hasPrefix("encoder") && hasPrefix("decoder") && hasPrefix("joiner") && entries.includes("tokens.txt");
	} catch {
		return false;
	}
}

function sanitizeWakePhrase(raw) {
	if (typeof raw !== "string") return DEFAULT_WAKE_PHRASE;
	const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 64);
	return cleaned || DEFAULT_WAKE_PHRASE;
}

function sanitizeShortcut(raw) {
	if (raw === null || raw === "") return null;
	if (typeof raw !== "string") throw new Error("Invalid push-to-talk shortcut.");
	const cleaned = raw.trim();
	if (!cleaned || cleaned.length > 64 || /[\r\n\0]/.test(cleaned)) {
		throw new Error("Invalid push-to-talk shortcut.");
	}
	return cleaned;
}

function createWakeWordController({
	dataDir,
	modelDir: configuredModelDir = null,
	resourcesPath = process.resourcesPath,
	extraModulePaths = null,
	workerPath = path.join(__dirname, "wake-word-worker.cjs"),
	globalShortcut = null,
	forkImpl = fork,
	env = process.env,
	now = () => Date.now(),
	logger = () => {},
	allowTestMode = false,
	maxRestarts = 2,
	healthyUptimeMs = HEALTHY_UPTIME_RESET_MS,
	requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
	let worker = null;
	let nextId = 1;
	let running = false;
	let workerMode = "idle";
	let sherpaAvailable = null;
	let wakePhrase = DEFAULT_WAKE_PHRASE;
	let threshold = 0.25;
	let score = 1.5;
	let testFixturePhrase = null;
	let lastError = null;
	let restartCount = 0;
	let healthyTimer = null;
	let pttShortcut = DEFAULT_PTT_SHORTCUT;
	let pttRegistered = false;
	let pttReason = null;
	let pttActive = false;

	const resolvedModulePaths = Array.isArray(extraModulePaths)
		? extraModulePaths.filter((p) => typeof p === "string" && p.trim())
		: typeof resourcesPath === "string" && resourcesPath.trim()
			? [
				path.join(resourcesPath, "server", "standalone", "node_modules"),
				path.join(resourcesPath, "server", "standalone"),
			]
			: [];

	const pinnedModelDir = typeof configuredModelDir === "string" && configuredModelDir.trim()
		? configuredModelDir.trim()
		: dataDir ? kwsModelDir(dataDir) : null;

	const detectedListeners = new Set();
	const pttListeners = new Set();
	let pushContext = null;

	function clearHealthyTimer() {
		if (healthyTimer !== null) {
			clearTimeout(healthyTimer);
			healthyTimer = null;
		}
	}

	function scheduleHealthyReset() {
		clearHealthyTimer();
		if (healthyUptimeMs <= 0) return;
		healthyTimer = setTimeout(() => {
			healthyTimer = null;
			if (running && worker && !worker.stopping) {
				restartCount = 0;
			}
		}, healthyUptimeMs);
		healthyTimer.unref?.();
	}

	function broadcast(channel, payload) {
		if (!pushContext) return;
		const { trustedAppWindows, origin } = pushContext;
		for (const win of trustedAppWindows) {
			try {
				if (!win || win.isDestroyed?.()) continue;
				const url = win.webContents?.mainFrame?.url;
				if (typeof url !== "string" || new URL(url).origin !== origin) continue;
				win.webContents.send(channel, payload);
			} catch {
				/* window mid-teardown */
			}
		}
	}

	function emitDetected(payload) {
		for (const cb of [...detectedListeners]) {
			try { cb(payload); } catch { /* isolate */ }
		}
		broadcast(IPC_CHANNELS.detected, payload);
	}

	function emitPtt(payload) {
		for (const cb of [...pttListeners]) {
			try { cb(payload); } catch { /* isolate */ }
		}
		broadcast(IPC_CHANNELS.ptt, payload);
	}

	function terminate(current, reason) {
		if (!current || current.stopping) return;
		current.stopping = true;
		for (const waiter of current.pending.values()) {
			clearTimeout(waiter.timer);
			waiter.reject(new Error(reason));
		}
		current.pending.clear();
		try {
			current.proc.kill("SIGKILL");
		} catch {
			/* already dead */
		}
	}

	function spawnWorker() {
		const proc = forkImpl(workerPath, [], {
			env: wakeWordEnv(env, { allowTestMode }),
			execArgv: [],
			serialization: "advanced",
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		let resolveClosed;
		const current = {
			proc,
			stopping: false,
			audioInFlight: false,
			pending: new Map(),
			closed: new Promise((resolve) => { resolveClosed = resolve; }),
		};

		proc.on("message", (message) => {
			if (!message || typeof message !== "object") return;
			if (message.type === "detected" && typeof message.keyword === "string") {
				emitDetected({
					keyword: message.keyword,
					timestamp: typeof message.timestamp === "number" ? message.timestamp : now(),
				});
				return;
			}
			if (message.id !== undefined && current.pending.has(message.id)) {
				const waiter = current.pending.get(message.id);
				current.pending.delete(message.id);
				clearTimeout(waiter.timer);
				waiter.resolve(message);
			}
		});

		proc.on("error", (err) => {
			const errMsg = err instanceof Error ? err.message : String(err);
			if (!current.stopping) {
				clearHealthyTimer();
				if (worker === current) {
					worker = null;
					running = false;
					workerMode = "idle";
					lastError = errMsg;
				}
				terminate(current, errMsg);
			}
		});

		proc.once("close", () => {
			clearHealthyTimer();
			const wasUnexpected = !current.stopping && running;
			current.stopping = true;
			current.audioInFlight = false;
			for (const waiter of current.pending.values()) {
				clearTimeout(waiter.timer);
				waiter.reject(new Error("Wake-word worker exited"));
			}
			current.pending.clear();
			if (worker === current) worker = null;
			resolveClosed();

			if (wasUnexpected) {
				if (restartCount < maxRestarts) {
					restartCount++;
					logger(`wake-word: worker crashed, restarting (${restartCount}/${maxRestarts})`);
					void startInternal(
						{
							wakePhrase,
							threshold,
							score,
							...(testFixturePhrase ? { testFixturePhrase } : {}),
						},
						{ isRestart: true },
					).catch((err) => {
						running = false;
						workerMode = "idle";
						lastError = err instanceof Error ? err.message : String(err);
					});
				} else {
					running = false;
					workerMode = "idle";
					lastError = "Wake-word worker stopped after repeated crashes.";
				}
			}
		});

		worker = current;
		return current;
	}

	function callWorker(current, payload, timeoutMs = requestTimeoutMs) {
		return new Promise((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				current.pending.delete(id);
				const errMsg = `Wake-word worker timed out on ${payload.type}`;
				if (!current.stopping) {
					clearHealthyTimer();
					if (worker === current) {
						worker = null;
						running = false;
						workerMode = "idle";
						lastError = errMsg;
					}
					terminate(current, errMsg);
				}
				reject(new Error(errMsg));
			}, timeoutMs);
			timer.unref?.();
			current.pending.set(id, { resolve, reject, timer });
			try {
				current.proc.send({ ...payload, id }, (err) => {
					if (err && current.pending.has(id)) {
						current.pending.delete(id);
						clearTimeout(timer);
						reject(err);
					}
				});
			} catch (err) {
				current.pending.delete(id);
				clearTimeout(timer);
				reject(err);
			}
		});
	}

	function unregisterPttShortcut() {
		if (!pttRegistered || !pttShortcut) return;
		try {
			globalShortcut?.unregister?.(pttShortcut);
		} catch {
			/* ignore */
		}
		pttRegistered = false;
	}

	function setPttShortcut(nextShortcut) {
		unregisterPttShortcut();
		const sanitized = sanitizeShortcut(nextShortcut);
		pttShortcut = sanitized;
		pttReason = null;
		if (!sanitized) {
			return { shortcut: null, registered: false, reason: "disabled" };
		}
		if (!globalShortcut || typeof globalShortcut.register !== "function") {
			pttReason = "Global shortcuts are unavailable in this runtime.";
			return { shortcut: sanitized, registered: false, reason: pttReason };
		}
		try {
			const ok = globalShortcut.register(sanitized, () => {
				pttActive = !pttActive;
				emitPtt({ active: pttActive, shortcut: sanitized, timestamp: now() });
			});
			pttRegistered = Boolean(ok);
			if (!pttRegistered) {
				pttReason = "OS or Wayland compositor declined global shortcut registration; use the dock/Mini-HUD button instead.";
			}
			return { shortcut: sanitized, registered: pttRegistered, reason: pttReason };
		} catch (err) {
			pttRegistered = false;
			pttReason = err instanceof Error ? err.message : "Failed to register global shortcut.";
			return { shortcut: sanitized, registered: false, reason: pttReason };
		}
	}

	function status() {
		const modelDir = pinnedModelDir;
		const modelInstalled = modelDir ? isKwsModelInstalled(modelDir) : false;
		return {
			running,
			mode: workerMode,
			wakePhrase,
			modelId: KWS_MODEL_ID,
			modelDir,
			modelInstalled,
			sherpaAvailable,
			ptt: {
				shortcut: pttShortcut,
				registered: pttRegistered,
				active: pttActive,
				reason: pttReason,
			},
			error: lastError,
		};
	}

	async function startInternal(options = {}, { isRestart = false } = {}) {
		if (!isRestart) {
			restartCount = 0;
		}
		wakePhrase = sanitizeWakePhrase(options.wakePhrase ?? wakePhrase);
		if (typeof options.threshold === "number" && Number.isFinite(options.threshold)) threshold = options.threshold;
		if (typeof options.score === "number" && Number.isFinite(options.score)) score = options.score;
		// SECURITY: modelDir is strictly pinned by main-process configuration (constructor/dataDir).
		// Any caller-supplied options.modelDir is ignored so renderers can never redirect native loads.
		testFixturePhrase = allowTestMode && typeof options.testFixturePhrase === "string" && options.testFixturePhrase.trim()
			? options.testFixturePhrase.trim()
			: null;

		const current = worker && !worker.stopping ? worker : spawnWorker();
		const reply = await callWorker(current, {
			type: "init",
			modelDir: pinnedModelDir,
			wakePhrase,
			threshold,
			score,
			extraModulePaths: resolvedModulePaths,
			...(testFixturePhrase ? { testFixturePhrase } : {}),
		});

		if (current.stopping || worker !== current) {
			return status();
		}

		sherpaAvailable = Boolean(reply.sherpaAvailable);
		workerMode = typeof reply.mode === "string" ? reply.mode : "idle";
		if (reply.ok) {
			running = true;
			lastError = null;
			// Only reset restartCount after sustained healthy uptime (not immediately on init).
			scheduleHealthyReset();
		} else {
			running = false;
			clearHealthyTimer();
			lastError = typeof reply.error === "string" ? reply.error : "Wake-word engine failed to initialize.";
		}
		return status();
	}

	async function start(options = {}) {
		return startInternal(options, { isRestart: false });
	}

	async function stop() {
		clearHealthyTimer();
		running = false;
		workerMode = "idle";
		const current = worker;
		if (!current) return status();
		current.stopping = true;
		try {
			await callWorker(current, { type: "stop" }, STOP_TIMEOUT_MS);
		} catch {
			try { current.proc.kill("SIGKILL"); } catch { /* ignore */ }
		}
		await Promise.race([
			current.closed,
			new Promise((resolve) => {
				const timer = setTimeout(() => {
					try { current.proc.kill("SIGKILL"); } catch { /* ignore */ }
					resolve();
				}, STOP_TIMEOUT_MS);
				timer.unref?.();
			}),
		]);
		return status();
	}

	function killImmediate() {
		clearHealthyTimer();
		running = false;
		workerMode = "idle";
		unregisterPttShortcut();
		const current = worker;
		worker = null;
		if (current) {
			terminate(current, "Wake-word worker killed immediately");
		}
	}

	async function feedPcm(pcm) {
		const current = worker;
		if (!running || !current || current.stopping) {
			return { ok: false, running: false };
		}
		let byteLength = 0;
		if (pcm instanceof Uint8Array || pcm instanceof Int16Array || Buffer.isBuffer(pcm)) {
			byteLength = pcm.byteLength;
		} else if (pcm instanceof ArrayBuffer) {
			byteLength = pcm.byteLength;
		} else if (Array.isArray(pcm)) {
			byteLength = pcm.length;
		} else {
			throw new Error("Invalid PCM audio chunk.");
		}
		if (byteLength === 0) return { ok: true, running: true };
		if (byteLength > MAX_PCM_CHUNK_BYTES) {
			throw new Error("PCM chunk exceeds maximum allowed size.");
		}
		// Bound in-flight PCM decode concurrency to 1 so slow native decode cannot build an unbounded IPC queue.
		if (current.audioInFlight) {
			return { ok: true, running: true, dropped: true };
		}
		const payload = pcm instanceof ArrayBuffer
			? new Uint8Array(pcm)
			: Array.isArray(pcm)
				? Uint8Array.from(pcm)
				: pcm;
		current.audioInFlight = true;
		try {
			await callWorker(current, { type: "audio", pcm: payload });
			return { ok: true, running: true, dropped: false };
		} finally {
			current.audioInFlight = false;
		}
	}

	async function setPhrase(nextPhrase) {
		const sanitized = sanitizeWakePhrase(nextPhrase);
		if (worker && !worker.stopping && running) {
			const reply = await callWorker(worker, { type: "set-phrase", wakePhrase: sanitized });
			if (!reply.ok) {
				throw new Error(typeof reply.error === "string" ? reply.error : "Failed to update wake phrase.");
			}
		}
		wakePhrase = sanitized;
		return status();
	}

	async function probeWorker() {
		const current = worker && !worker.stopping ? worker : spawnWorker();
		return callWorker(current, { type: "probe", extraModulePaths: resolvedModulePaths });
	}

	function registerIPC({ ipcMain, BrowserWindow, trustedAppWindows, origin, trustedSender = defaultTrustedSender }) {
		pushContext = { trustedAppWindows, origin };
		const requireTrusted = (event) => {
			const win = BrowserWindow.fromWebContents(event.sender);
			if (!trustedAppWindows.has(win) || !trustedSender(event, origin, BrowserWindow)) {
				throw new Error("Untrusted desktop request.");
			}
		};
		ipcMain.handle(IPC_CHANNELS.status, (event) => {
			requireTrusted(event);
			return status();
		});
		ipcMain.handle(IPC_CHANNELS.start, (event, rawOptions) => {
			requireTrusted(event);
			const opts = rawOptions && typeof rawOptions === "object" ? rawOptions : {};
			// Explicitly allowlist renderer-controllable fields; never accept modelDir or testFixturePhrase over IPC.
			return start({
				...(opts.wakePhrase !== undefined ? { wakePhrase: opts.wakePhrase } : {}),
				...(opts.threshold !== undefined ? { threshold: opts.threshold } : {}),
				...(opts.score !== undefined ? { score: opts.score } : {}),
			});
		});
		ipcMain.handle(IPC_CHANNELS.stop, (event) => {
			requireTrusted(event);
			return stop();
		});
		ipcMain.handle(IPC_CHANNELS.feedPcm, (event, pcm) => {
			requireTrusted(event);
			return feedPcm(pcm);
		});
		ipcMain.handle(IPC_CHANNELS.setPhrase, (event, phrase) => {
			requireTrusted(event);
			return setPhrase(phrase);
		});
		ipcMain.handle(IPC_CHANNELS.setPttShortcut, (event, shortcut) => {
			requireTrusted(event);
			return setPttShortcut(shortcut);
		});
	}

	function onDetected(cb) {
		detectedListeners.add(cb);
		return () => detectedListeners.delete(cb);
	}

	function onPtt(cb) {
		pttListeners.add(cb);
		return () => pttListeners.delete(cb);
	}

	async function dispose() {
		unregisterPttShortcut();
		try {
			await stop();
		} catch {
			/* ignore during quit */
		}
	}

	return {
		status,
		start,
		stop,
		killImmediate,
		feedPcm,
		setPhrase,
		setPttShortcut,
		probeWorker,
		onDetected,
		onPtt,
		registerIPC,
		dispose,
	};
}

module.exports = {
	KWS_MODEL_ID,
	DEFAULT_WAKE_PHRASE,
	DEFAULT_PTT_SHORTCUT,
	IPC_CHANNELS,
	wakeWordEnv,
	kwsModelDir,
	isKwsModelInstalled,
	createWakeWordController,
};
