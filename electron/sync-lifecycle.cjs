"use strict";
/**
 * Electron main sync lifecycle coordinator:
 *  1. Pre-boot pull before `startServer()` spawns Next (fast timeout, offline-safe).
 *  2. Newer-schema refusal guard (`data-format.json` & `graph/format.json`).
 *  3. Post-pull reload (schema check -> optional restart / `/api/sync/reload` -> renderer notify).
 *  4. Debounced post-settlement background push (10s default) and bounded `before-quit`
 *     best-effort push (hard 5000ms timeout so quitting never hangs).
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const SYNC_LIFECYCLE_IPC_CHANNEL = "lh:sync:lifecycle";
const DEFAULT_PRE_BOOT_TIMEOUT_MS = 8_000;
const DEFAULT_QUIT_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_DEBOUNCE_MS = 10_000;
const PLUGIN_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_ENTRY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.cjs$/;

/** Matches src/core/data-format.ts CURRENT_DATA_FORMAT. */
const SUPPORTED_DATA_FORMAT = Object.freeze({
	chats: 2,
	graph: 1,
	settings: 1,
});

function validVersion(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readJsonIfPresent(file, io = fs) {
	try {
		return JSON.parse(io.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/** Read-only schema check for Electron main (mirrors src/store/data-format.ts). */
function checkDataFormatCompatibility(dataDir, supported = SUPPORTED_DATA_FORMAT, io = fs) {
	const rootJson = readJsonIfPresent(path.join(dataDir, "data-format.json"), io);
	const graphJson = readJsonIfPresent(path.join(dataDir, "graph", "format.json"), io);

	const found = {};
	const incompatible = [];

	if (rootJson && typeof rootJson === "object" && !Array.isArray(rootJson)) {
		const chats = validVersion(rootJson.chats);
		const chatAlias = validVersion(rootJson.chat);
		if (chats !== undefined || chatAlias !== undefined) {
			found.chats = Math.max(chats ?? 0, chatAlias ?? 0);
		}
		const graph = validVersion(rootJson.graph);
		if (graph !== undefined) found.graph = graph;
		const settings = validVersion(rootJson.settings);
		if (settings !== undefined) found.settings = settings;

		for (const area of ["chats", "graph", "settings"]) {
			if (found[area] !== undefined && found[area] > supported[area]) {
				incompatible.push({ area, found: found[area], supported: supported[area], source: "data-format.json" });
			}
		}
	}

	if (graphJson && typeof graphJson === "object" && !Array.isArray(graphJson)) {
		const gv = validVersion(graphJson.version);
		if (gv !== undefined) {
			found.graph = Math.max(found.graph ?? 0, gv);
			if (gv > supported.graph && !incompatible.some((item) => item.area === "graph" && item.found >= gv)) {
				incompatible.push({ area: "graph", found: gv, supported: supported.graph, source: "graph/format.json" });
			}
		}
	}

	if (incompatible.length === 0) {
		return { compatible: true, supported, found, incompatible: [] };
	}
	const details = incompatible
		.map((item) => `${item.area} v${item.found} (supported <= v${item.supported}, from ${item.source})`)
		.join(", ");
	return {
		compatible: false,
		supported,
		found,
		incompatible,
		message: `Refusing to load newer data format: ${details}. Update LearnHarness before syncing or loading this folder.`,
	};
}

/** Discover enabled community plugins with a safe, regular dist/<backend>.cjs entry. */
function discoverEnabledPluginBackends(dataDir, io = fs) {
	const statePath = path.join(dataDir, "plugins-state.json");
	const state = readJsonIfPresent(statePath, io);
	if (!state || state.version !== 1 || state.communityEnabled !== true || !state.enabled || typeof state.enabled !== "object") {
		return [];
	}

	const pluginsRoot = path.join(dataDir, "plugins");
	const results = [];
	for (const [id, enabled] of Object.entries(state.enabled)) {
		if (enabled !== true || !PLUGIN_ID_PATTERN.test(id)) continue;
		try {
			const rootDir = path.join(pluginsRoot, id);
			const rootStat = io.lstatSync(rootDir);
			if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
			const distDir = path.join(rootDir, "dist");
			const distStat = io.lstatSync(distDir);
			if (distStat.isSymbolicLink() || !distStat.isDirectory()) continue;
			const manifestPath = path.join(distDir, "manifest.json");
			const manifestStat = io.lstatSync(manifestPath);
			if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) continue;
			const manifest = JSON.parse(io.readFileSync(manifestPath, "utf8"));
			if (!manifest || manifest.id !== id || manifest.apiVersion !== 1 || typeof manifest.backend !== "string" || !SAFE_ENTRY_PATTERN.test(manifest.backend)) {
				continue;
			}
			const backendEntry = path.join(distDir, manifest.backend);
			const entryStat = io.lstatSync(backendEntry);
			if (entryStat.isSymbolicLink() || !entryStat.isFile()) continue;
			results.push({
				id,
				directory: distDir,
				dataDirectory: path.join(rootDir, "data"),
				backendEntry,
			});
		} catch {
			/* malformed or missing plugin never blocks startup */
		}
	}
	return results;
}

function withHardTimeout(promiseFactory, timeoutMs, abortController, label) {
	let timer = null;
	let timedOut = false;
	const timeoutPromise = new Promise((resolve) => {
		timer = setTimeout(() => {
			timedOut = true;
			try { abortController.abort(new Error(`${label} timed out after ${timeoutMs}ms`)); } catch { /* ignore */ }
			resolve({ timedOut: true });
		}, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
	});

	const workPromise = Promise.resolve()
		.then(() => promiseFactory())
		.then(
			(value) => ({ timedOut: false, value }),
			(error) => ({ timedOut, error }),
		);

	return Promise.race([workPromise, timeoutPromise]).finally(() => {
		if (timer !== null) clearTimeout(timer);
	});
}

function makeSecretCallbacks(secrets) {
	return {
		getSyncSecret: async (key) => (secrets ? secrets.get(key) : null),
		setSyncSecret: async (key, value) => {
			if (!secrets) throw new Error("Sync secret storage unavailable");
			secrets.set(key, value);
		},
		hasSyncSecret: async (key) => (secrets ? secrets.has(key) : false),
		deleteSyncSecret: async (key) => (secrets ? secrets.delete(key) : false),
	};
}

/**
 * Run pre-boot pull BEFORE `startServer()` spawns the Next server.
 * Fast timeout (default 8000ms) + offline/error fallback so launch is never blocked.
 */
async function runPreBootPull({
	dataDir,
	timeoutMs = DEFAULT_PRE_BOOT_TIMEOUT_MS,
	secrets = null,
	runner = null,
	loadModule = (entry) => require(entry),
	log = () => {},
	io = fs,
}) {
	const startedAt = Date.now();
	const controller = new AbortController();
	const ranPlugins = [];
	const errors = [];
	const secretCallbacks = makeSecretCallbacks(secrets);

	const outcome = await withHardTimeout(async () => {
		if (typeof runner === "function") {
			await runner({
				dataDir,
				directory: dataDir,
				dataDirectory: dataDir,
				signal: controller.signal,
				checkDataFormat: (dir = dataDir) => checkDataFormatCompatibility(dir, SUPPORTED_DATA_FORMAT, io),
				...secretCallbacks,
			});
			ranPlugins.push("configured-runner");
			return;
		}

		const plugins = discoverEnabledPluginBackends(dataDir, io);
		for (const plugin of plugins) {
			if (controller.signal.aborted) break;
			try {
				const mod = loadModule(plugin.backendEntry);
				if (!mod || typeof mod.beforeLoad !== "function") continue;
				ranPlugins.push(plugin.id);
				await mod.beforeLoad({
					dataDir,
					directory: plugin.directory,
					dataDirectory: plugin.dataDirectory,
					signal: controller.signal,
					checkDataFormat: (dir = dataDir) => checkDataFormatCompatibility(dir, SUPPORTED_DATA_FORMAT, io),
					...secretCallbacks,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				errors.push(`${plugin.id}: ${message}`);
				log(`sync pre-boot pull (${plugin.id}) skipped: ${message}`);
			}
		}
	}, timeoutMs, controller, "Pre-boot sync pull");

	if (outcome.timedOut) {
		const message = `Pre-boot sync pull timed out after ${timeoutMs}ms — continuing offline.`;
		errors.push(message);
		log(message);
	} else if (outcome.error) {
		const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
		errors.push(message);
		log(`sync pre-boot pull failed (continuing offline): ${message}`);
	}

	const compatibility = checkDataFormatCompatibility(dataDir, SUPPORTED_DATA_FORMAT, io);
	let startupWarning = null;
	if (!compatibility.compatible) {
		startupWarning = compatibility.message;
		log(`sync schema warning: ${startupWarning}`);
	}

	return {
		ok: compatibility.compatible && !outcome.timedOut && errors.length === 0,
		compatible: compatibility.compatible,
		compatibility,
		startupWarning,
		timedOut: Boolean(outcome.timedOut),
		ranPlugins,
		errors,
		durationMs: Date.now() - startedAt,
	};
}

function postJsonLocal(urlString, body, headers = {}) {
	return new Promise((resolve, reject) => {
		const target = new URL(urlString);
		const payload = JSON.stringify(body ?? {});
		const req = http.request(
			{
				hostname: target.hostname,
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(payload),
					...headers,
				},
			},
			(res) => {
				let raw = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => { raw += chunk; });
				res.on("end", () => {
					let parsed = null;
					try { parsed = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
					resolve({ status: res.statusCode ?? 500, body: parsed });
				});
			},
		);
		req.on("error", reject);
		req.setTimeout(5_000, () => req.destroy(new Error("reload request timed out")));
		req.write(payload);
		req.end();
	});
}

/**
 * Post-pull reload: verifies schema compatibility first, then restarts/reloads
 * server and notifies open BrowserWindows + SSE subscribers.
 */
async function reloadAfterPull({
	dataDir,
	serverUrl = null,
	desktopAPISecret = null,
	restartServer = null,
	broadcastReload = null,
	windows = [],
	reason = "sync-pull",
	changedFiles = undefined,
	log = () => {},
	io = fs,
}) {
	const compatibility = checkDataFormatCompatibility(dataDir, SUPPORTED_DATA_FORMAT, io);
	if (!compatibility.compatible) {
		log(`sync reload refused: ${compatibility.message}`);
		return {
			ok: false,
			status: 409,
			compatibility,
			error: compatibility.message,
		};
	}

	if (typeof restartServer === "function") {
		await restartServer();
	} else if (serverUrl) {
		const headers = desktopAPISecret ? { "x-learnharness-desktop": desktopAPISecret } : {};
		const response = await postJsonLocal(`${serverUrl.replace(/\/$/, "")}/api/sync/reload`, { reason, changedFiles }, headers);
		if (response.status >= 400) {
			return {
				ok: false,
				status: response.status,
				compatibility,
				error: response.body?.error ?? `Server reload failed (${response.status})`,
			};
		}
	}

	if (typeof broadcastReload === "function") {
		await broadcastReload({ reason, changedFiles });
	}

	const reloadedAt = new Date().toISOString();
	for (const win of windows) {
		try {
			if (win && !win.isDestroyed?.()) {
				win.webContents?.send?.("lh:sync:reloaded", { timestamp: reloadedAt, reason, changedFiles });
			}
		} catch {
			/* window tearing down */
		}
	}

	return {
		ok: true,
		status: 200,
		reloadedAt,
		compatibility,
	};
}

/** Stateful lifecycle manager used by electron/main.cjs (and testable standalone). */
function createSyncLifecycle({
	dataDir,
	secrets = null,
	log = () => {},
	preBootTimeoutMs = DEFAULT_PRE_BOOT_TIMEOUT_MS,
	quitTimeoutMs = DEFAULT_QUIT_TIMEOUT_MS,
	idleDebounceMs = DEFAULT_IDLE_DEBOUNCE_MS,
	io = fs,
} = {}) {
	let lastPreBoot = null;
	let startupWarning = null;
	let idleTimer = null;
	let idlePushRunning = false;
	let quitStarted = false;
	let quitCompleted = false;
	let activeChild = null;
	let beforeQuitResolvers = [];

	function status() {
		return {
			lastPreBoot,
			startupWarning,
			idlePushScheduled: idleTimer !== null,
			idlePushRunning,
			quitting: quitStarted,
		};
	}

	async function preBoot(overrides = {}) {
		const result = await runPreBootPull({
			dataDir: overrides.dataDir ?? dataDir,
			timeoutMs: overrides.timeoutMs ?? preBootTimeoutMs,
			secrets: overrides.secrets ?? secrets,
			runner: overrides.runner ?? null,
			loadModule: overrides.loadModule,
			log,
			io,
		});
		lastPreBoot = result;
		startupWarning = result.startupWarning;
		return result;
	}

	function cancelIdlePush() {
		if (idleTimer !== null) {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
	}

	function scheduleIdlePush(pushFn, debounceMs = idleDebounceMs) {
		if (quitStarted || typeof pushFn !== "function") return;
		cancelIdlePush();
		idleTimer = setTimeout(async () => {
			idleTimer = null;
			if (quitStarted || idlePushRunning) return;
			idlePushRunning = true;
			try {
				await pushFn();
			} catch (error) {
				log(`sync debounced idle push failed: ${error instanceof Error ? error.message : String(error)}`);
			} finally {
				idlePushRunning = false;
			}
		}, debounceMs);
		if (typeof idleTimer.unref === "function") idleTimer.unref();
	}

	function attachChild(child, handlers = {}) {
		let disposed = false;
		activeChild = child;
		const listener = (message) => {
			if (disposed || !message || message.channel !== SYNC_LIFECYCLE_IPC_CHANNEL || typeof message.op !== "string") {
				return;
			}
			try {
				if (message.op === "before-quit-done") {
					const waiters = beforeQuitResolvers.splice(0);
					for (const resolve of waiters) resolve();
				} else if (message.op === "reloaded") {
					handlers.onReloaded?.({ timestamp: message.timestamp, reason: message.reason });
				} else if (message.op === "idle-settled") {
					handlers.onIdleSettled?.();
				}
			} catch {
				/* isolate lifecycle listener */
			}
		};
		child.on("message", listener);
		const onExit = () => {
			const waiters = beforeQuitResolvers.splice(0);
			for (const resolve of waiters) resolve();
			if (activeChild === child) activeChild = null;
		};
		child.once("exit", onExit);
		return {
			dispose() {
				disposed = true;
				child.removeListener("message", listener);
				child.removeListener("exit", onExit);
				if (activeChild === child) activeChild = null;
			},
		};
	}

	function notifyChildBeforeQuit(timeoutMs) {
		if (!activeChild || !activeChild.connected) return Promise.resolve();
		return new Promise((resolve) => {
			beforeQuitResolvers.push(resolve);
			try {
				activeChild.send({ channel: SYNC_LIFECYCLE_IPC_CHANNEL, op: "before-quit", timeoutMs }, (err) => {
					if (err) {
						beforeQuitResolvers = beforeQuitResolvers.filter((fn) => fn !== resolve);
						resolve();
					}
				});
			} catch {
				beforeQuitResolvers = beforeQuitResolvers.filter((fn) => fn !== resolve);
				resolve();
			}
		});
	}

	/**
	 * Hold Electron `before-quit` ONCE for a best-effort push with a hard timeout
	 * (default 5000ms) so quitting NEVER hangs, then kill the server and quit.
	 */
	function handleBeforeQuit(event, { timeoutMs = quitTimeoutMs, runPush = null, killServer = null, quit = null } = {}) {
		if (quitCompleted) {
			killServer?.();
			return null;
		}
		if (quitStarted) {
			event?.preventDefault?.();
			return null;
		}
		quitStarted = true;
		cancelIdlePush();

		const hasWork = typeof runPush === "function" || Boolean(activeChild && activeChild.connected);
		if (!hasWork) {
			quitCompleted = true;
			killServer?.();
			return Promise.resolve({ timedOut: false, skipped: true });
		}

		event?.preventDefault?.();
		const controller = new AbortController();
		const startedAt = Date.now();
		return withHardTimeout(async () => {
			if (typeof runPush === "function") {
				await runPush({ signal: controller.signal });
			} else {
				await notifyChildBeforeQuit(timeoutMs);
			}
		}, timeoutMs, controller, "On-quit sync push").then((outcome) => {
			if (outcome.timedOut) {
				log(`sync on-quit push reached ${timeoutMs}ms timeout — quitting cleanly.`);
			} else if (outcome.error) {
				log(`sync on-quit push failed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`);
			}
			quitCompleted = true;
			killServer?.();
			quit?.();
			return {
				timedOut: Boolean(outcome.timedOut),
				skipped: false,
				durationMs: Date.now() - startedAt,
				...(outcome.error ? { error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) } : {}),
			};
		});
	}

	return {
		status,
		runPreBootPull: preBoot,
		reloadAfterPull: (opts) => reloadAfterPull({ dataDir, log, io, ...opts }),
		scheduleIdlePush,
		cancelIdlePush,
		attachChild,
		handleBeforeQuit,
	};
}

module.exports = {
	SYNC_LIFECYCLE_IPC_CHANNEL,
	SUPPORTED_DATA_FORMAT,
	DEFAULT_PRE_BOOT_TIMEOUT_MS,
	DEFAULT_QUIT_TIMEOUT_MS,
	DEFAULT_IDLE_DEBOUNCE_MS,
	checkDataFormatCompatibility,
	discoverEnabledPluginBackends,
	runPreBootPull,
	reloadAfterPull,
	createSyncLifecycle,
};
