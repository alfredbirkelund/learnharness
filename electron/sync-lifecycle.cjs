"use strict";
/**
 * Electron main sync lifecycle coordinator:
 *  1. Pre-boot pull before `startServer()` spawns Next (fast timeout, bounded
 *     abort grace, offline-safe, strict plugin manifest + symlink verification).
 *  2. Newer-schema refusal guard (`data-format.json` & `graph/format.json`).
 *  3. Post-pull reload (schema check -> optional restart / `/api/sync/reload` ->
 *     single renderer notify).
 *  4. Bounded `before-quit` best-effort push (hard 5000ms timeout so quitting
 *     never hangs).
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const SYNC_LIFECYCLE_IPC_CHANNEL = "lh:sync:lifecycle";
const DEFAULT_PRE_BOOT_TIMEOUT_MS = 8_000;
const DEFAULT_QUIT_TIMEOUT_MS = 5_000;
const DEFAULT_ABORT_GRACE_MS = 500;
const PLUGIN_API_VERSION = 1;
const PLUGIN_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Must stay in exact parity with src/core/data-format.ts CURRENT_DATA_FORMAT (verified by tests/github-sync.test.ts). */
const SUPPORTED_DATA_FORMAT = Object.freeze({
	chats: 2,
	graph: 1,
	settings: 1,
});

const FALLBACK_CORE_PLUGIN_IDS = Object.freeze([
	"flashcards",
	"coding-questions",
	"drawing-pad",
	"rich-code-blocks",
	"session-notes",
]);

function readDefaultAppVersion() {
	try {
		const pkg = require("../package.json");
		if (pkg && typeof pkg.version === "string" && SEMVER_PATTERN.test(pkg.version)) {
			return pkg.version;
		}
	} catch {
		/* fallback below */
	}
	return "0.0.0";
}

function readReservedCorePluginIds() {
	const candidates = [
		path.join(__dirname, "..", "core-plugins.json"),
		...(typeof process.resourcesPath === "string" && process.resourcesPath
			? [path.join(process.resourcesPath, "server", "standalone", "core-plugins.json")]
			: []),
	];
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
			if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string" && PLUGIN_ID_PATTERN.test(item))) {
				return Object.freeze([...parsed]);
			}
		} catch {
			/* try next candidate */
		}
	}
	return FALLBACK_CORE_PLUGIN_IDS;
}

const DEFAULT_APP_VERSION = readDefaultAppVersion();
const RESERVED_CORE_PLUGIN_IDS = readReservedCorePluginIds();

function validVersion(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseSemver(value) {
	if (typeof value !== "string" || !SEMVER_PATTERN.test(value)) return null;
	return value.split(".").map(Number);
}

function compareSemver(a, b) {
	const va = parseSemver(a);
	const vb = parseSemver(b);
	if (!va || !vb) return NaN;
	for (let i = 0; i < 3; i++) {
		if (va[i] !== vb[i]) return va[i] > vb[i] ? 1 : -1;
	}
	return 0;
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

/** Validate a community plugin manifest identically to src/core/plugins.ts parsePluginManifest. */
function validatePluginManifest(manifest, expectedId, appVersion = DEFAULT_APP_VERSION) {
	if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false;
	if (!PLUGIN_ID_PATTERN.test(expectedId) || manifest.id !== expectedId) return false;
	if (manifest.apiVersion !== PLUGIN_API_VERSION) return false;
	for (const key of ["name", "version", "minAppVersion"]) {
		if (typeof manifest[key] !== "string" || !manifest[key].trim()) return false;
	}
	if (!parseSemver(manifest.version) || !parseSemver(manifest.minAppVersion)) return false;
	const cmp = compareSemver(appVersion, manifest.minAppVersion);
	if (Number.isNaN(cmp) || cmp < 0) return false;
	for (const key of ["description", "author"]) {
		if (manifest[key] !== undefined && typeof manifest[key] !== "string") return false;
	}
	for (const [key, ext] of [["main", ".js"], ["backend", ".cjs"], ["styles", ".css"]]) {
		if (manifest[key] !== undefined) {
			if (typeof manifest[key] !== "string" || !SAFE_SEGMENT_PATTERN.test(manifest[key]) || !manifest[key].endsWith(ext)) {
				return false;
			}
		}
	}
	if (manifest.styles && !manifest.main) return false;
	if (!manifest.backend) return false;
	return true;
}

/** Verify no symlinks or escaping paths exist anywhere inside plugin `dist/`. */
function assertRegularTreeWithoutSymlinks(rootDir, io = fs) {
	const rootStat = io.lstatSync(rootDir);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
	const realRoot = typeof io.realpathSync === "function" ? io.realpathSync(rootDir) : path.resolve(rootDir);

	function walk(currentDir) {
		const entries = io.readdirSync(currentDir);
		for (const name of entries) {
			const full = path.join(currentDir, name);
			const stat = io.lstatSync(full);
			if (stat.isSymbolicLink()) return false;
			const realFull = typeof io.realpathSync === "function" ? io.realpathSync(full) : path.resolve(full);
			if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) return false;
			if (stat.isDirectory()) {
				if (!walk(full)) return false;
			} else if (!stat.isFile()) {
				return false;
			}
		}
		return true;
	}

	return walk(rootDir);
}

/** Discover enabled community plugins with a safe, validated, symlink-free dist/<backend>.cjs entry. */
function discoverEnabledPluginBackends(dataDir, io = fs, options = {}) {
	const appVersion = typeof options.appVersion === "string" ? options.appVersion : DEFAULT_APP_VERSION;
	const reservedIds = options.reservedIds instanceof Set
		? options.reservedIds
		: new Set(Array.isArray(options.reservedIds) ? options.reservedIds : RESERVED_CORE_PLUGIN_IDS);

	const statePath = path.join(dataDir, "plugins-state.json");
	try {
		const stateStat = io.lstatSync(statePath);
		if (stateStat.isSymbolicLink() || !stateStat.isFile()) return [];
	} catch {
		return [];
	}
	const state = readJsonIfPresent(statePath, io);
	if (!state || state.version !== 1 || state.communityEnabled !== true || !state.enabled || typeof state.enabled !== "object") {
		return [];
	}

	const pluginsRoot = path.join(dataDir, "plugins");
	try {
		const pluginsRootStat = io.lstatSync(pluginsRoot);
		if (pluginsRootStat.isSymbolicLink() || !pluginsRootStat.isDirectory()) return [];
	} catch {
		return [];
	}

	const results = [];
	for (const [id, enabled] of Object.entries(state.enabled)) {
		if (enabled !== true || !PLUGIN_ID_PATTERN.test(id) || reservedIds.has(id)) continue;
		try {
			const rootDir = path.join(pluginsRoot, id);
			const rootStat = io.lstatSync(rootDir);
			if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
			const distDir = path.join(rootDir, "dist");
			if (!assertRegularTreeWithoutSymlinks(distDir, io)) continue;
			const manifestPath = path.join(distDir, "manifest.json");
			const manifestStat = io.lstatSync(manifestPath);
			if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) continue;
			const manifest = JSON.parse(io.readFileSync(manifestPath, "utf8"));
			if (!validatePluginManifest(manifest, id, appVersion)) {
				continue;
			}
			for (const entry of [manifest.main, manifest.backend, manifest.styles]) {
				if (!entry) continue;
				const entryPath = path.join(distDir, entry);
				const entryStat = io.lstatSync(entryPath);
				if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
					throw new Error(`Invalid plugin entry: ${entry}`);
				}
			}
			const backendEntry = path.join(distDir, manifest.backend);
			results.push({
				id,
				directory: distDir,
				dataDirectory: path.join(rootDir, "data"),
				backendEntry,
			});
		} catch {
			/* malformed, incompatible, or symlinked plugin never blocks startup */
		}
	}
	return results;
}

async function withHardTimeout(promiseFactory, timeoutMs, abortController, label, abortGraceMs = Math.min(DEFAULT_ABORT_GRACE_MS, timeoutMs)) {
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

	let result;
	try {
		result = await Promise.race([workPromise, timeoutPromise]);
	} finally {
		if (timer !== null) clearTimeout(timer);
	}

	if (result.timedOut) {
		const graceMs = typeof abortGraceMs === "number" && Number.isFinite(abortGraceMs) && abortGraceMs > 0 ? abortGraceMs : 0;
		let settledAfterAbort = false;
		if (graceMs > 0) {
			let graceTimer = null;
			try {
				settledAfterAbort = await Promise.race([
					workPromise.then(() => true, () => true),
					new Promise((resolve) => {
						graceTimer = setTimeout(() => resolve(false), graceMs);
						if (typeof graceTimer.unref === "function") graceTimer.unref();
					}),
				]);
			} finally {
				if (graceTimer !== null) clearTimeout(graceTimer);
			}
		}
		return { timedOut: true, settledAfterAbort };
	}

	return result;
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
 * Fast timeout (default 8000ms) + bounded abort-settle grace + offline/error fallback
 * so launch is never blocked and aborted hooks do not race server startup.
 */
async function runPreBootPull({
	dataDir,
	timeoutMs = DEFAULT_PRE_BOOT_TIMEOUT_MS,
	abortGraceMs = undefined,
	appVersion = DEFAULT_APP_VERSION,
	reservedIds = RESERVED_CORE_PLUGIN_IDS,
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

		const plugins = discoverEnabledPluginBackends(dataDir, io, { appVersion, reservedIds });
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
	}, timeoutMs, controller, "Pre-boot sync pull", abortGraceMs);

	if (outcome.timedOut) {
		const suffix = outcome.settledAfterAbort ? "aborted cleanly" : "hook did not settle within grace window";
		const message = `Pre-boot sync pull timed out after ${timeoutMs}ms (${suffix}) — continuing offline.`;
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
		settledAfterAbort: outcome.timedOut ? Boolean(outcome.settledAfterAbort) : undefined,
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
 * server and notifies open BrowserWindows once (without duplicating server IPC).
 */
async function reloadAfterPull({
	dataDir,
	serverUrl = null,
	desktopAPISecret = null,
	restartServer = null,
	broadcastReload = null,
	windows = [],
	serverNotifiesWindows = false,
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

	let usedServerReload = false;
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
		usedServerReload = true;
	}

	if (typeof broadcastReload === "function") {
		await broadcastReload({ reason, changedFiles });
	}

	const reloadedAt = new Date().toISOString();
	// Avoid double `lh:sync:reloaded` emission when the attached server child
	// already relays `op: "reloaded"` over desktop IPC.
	if (!(usedServerReload && serverNotifiesWindows)) {
		for (const win of windows) {
			try {
				if (win && !win.isDestroyed?.()) {
					win.webContents?.send?.("lh:sync:reloaded", { timestamp: reloadedAt, reason, changedFiles });
				}
			} catch {
				/* window tearing down */
			}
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
	appVersion = DEFAULT_APP_VERSION,
	reservedIds = RESERVED_CORE_PLUGIN_IDS,
	io = fs,
} = {}) {
	let lastPreBoot = null;
	let startupWarning = null;
	let quitStarted = false;
	let quitCompleted = false;
	let activeChild = null;
	let beforeQuitResolvers = [];

	function status() {
		return {
			compatible: lastPreBoot ? Boolean(lastPreBoot.compatible) : true,
			lastPreBoot,
			startupWarning,
			quitting: quitStarted,
		};
	}

	async function preBoot(overrides = {}) {
		const result = await runPreBootPull({
			dataDir: overrides.dataDir ?? dataDir,
			timeoutMs: overrides.timeoutMs ?? preBootTimeoutMs,
			abortGraceMs: overrides.abortGraceMs,
			appVersion: overrides.appVersion ?? appVersion,
			reservedIds: overrides.reservedIds ?? reservedIds,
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
		}, timeoutMs, controller, "On-quit sync push", 0).then((outcome) => {
			if (outcome.timedOut) {
				log(`sync on-quit push reached ${timeoutMs}ms timeout — quitting cleanly.`);
			} else if (outcome.error) {
				log(`sync on-quit push failed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`);
			}
			quitCompleted = true;
			try {
				killServer?.();
			} catch (err) {
				log(`sync on-quit killServer failed: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				quit?.();
			}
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
		reloadAfterPull: (opts) => reloadAfterPull({
			dataDir,
			log,
			io,
			serverNotifiesWindows: Boolean(activeChild && activeChild.connected),
			...opts,
		}),
		attachChild,
		handleBeforeQuit,
	};
}

module.exports = {
	SYNC_LIFECYCLE_IPC_CHANNEL,
	SUPPORTED_DATA_FORMAT,
	RESERVED_CORE_PLUGIN_IDS,
	DEFAULT_APP_VERSION,
	DEFAULT_PRE_BOOT_TIMEOUT_MS,
	DEFAULT_QUIT_TIMEOUT_MS,
	DEFAULT_ABORT_GRACE_MS,
	checkDataFormatCompatibility,
	validatePluginManifest,
	discoverEnabledPluginBackends,
	runPreBootPull,
	reloadAfterPull,
	createSyncLifecycle,
};
