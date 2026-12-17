"use strict";
/**
 * Floating always-on-top Mini-HUD window supervisor + trusted-window IPC bridge.
 *
 * Security posture matches electron/main.cjs:
 *   - contextIsolation: true, sandbox: true, nodeIntegration: false, preload.cjs
 *   - Registered in trustedAppWindows while open; navigation pinned to owned loopback origin.
 *   - All IPC channels strictly require trustedAppWindows + trustedSender origin checks.
 */
const path = require("node:path");
const { trustedSender: defaultTrustedSender } = require("./chatgpt-ipc.cjs");

const MINI_HUD_TITLE = "LearnHarness Mini-HUD";
const MINI_HUD_PATH = "/mini-hud";

const MINI_HUD_ACTIONS = new Set([
	"mute",
	"ptt-start",
	"ptt-end",
	"simulate-wake",
	"expand-main",
	"open-demo",
]);

const IPC_CHANNELS = Object.freeze({
	toggle: "lh:hud:toggle",
	open: "lh:hud:open",
	close: "lh:hud:close",
	syncState: "lh:hud:sync-state",
	getState: "lh:hud:get-state",
	action: "lh:hud:action",
	focusMain: "lh:hud:focus-main",
	statePush: "lh:hud:state",
	actionPush: "lh:hud:action",
});

function defaultHudState() {
	return {
		chatId: null,
		subject: "LearnHarness",
		mode: "wake-word",
		phase: "standby",
		provider: "gemini",
		wakePhrase: "Socrates",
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

function boundedString(value, maxLen, fallback = null) {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

function sanitizeHudState(raw, previous = defaultHudState()) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return previous;
	const modes = new Set(["wake-word", "push-to-talk", "open"]);
	const phases = new Set(["off", "standby", "awake", "speaking", "reconnecting"]);
	const providers = new Set(["gemini", "openai"]);

	let demoReady = previous.demoReady;
	if (Object.prototype.hasOwnProperty.call(raw, "demoReady")) {
		if (raw.demoReady === null) {
			demoReady = null;
		} else if (raw.demoReady && typeof raw.demoReady === "object" && !Array.isArray(raw.demoReady)) {
			const jobId = boundedString(raw.demoReady.jobId, 128);
			const title = boundedString(raw.demoReady.title, 160);
			const kind = raw.demoReady.kind === "visual" ? "visual" : "demo";
			if (jobId && title) {
				demoReady = {
					jobId,
					kind,
					title,
					at: typeof raw.demoReady.at === "number" && Number.isFinite(raw.demoReady.at) ? raw.demoReady.at : Date.now(),
				};
			}
		}
	}

	return {
		chatId: raw.chatId === null ? null : (boundedString(raw.chatId, 128) ?? previous.chatId),
		subject: boundedString(raw.subject, 160) ?? previous.subject,
		mode: typeof raw.mode === "string" && modes.has(raw.mode) ? raw.mode : previous.mode,
		phase: typeof raw.phase === "string" && phases.has(raw.phase) ? raw.phase : previous.phase,
		provider: typeof raw.provider === "string" && providers.has(raw.provider) ? raw.provider : previous.provider,
		wakePhrase: boundedString(raw.wakePhrase, 64) ?? previous.wakePhrase,
		muted: typeof raw.muted === "boolean" ? raw.muted : previous.muted,
		streamingAudio: typeof raw.streamingAudio === "boolean" ? raw.streamingAudio : previous.streamingAudio,
		screenActive: typeof raw.screenActive === "boolean" ? raw.screenActive : previous.screenActive,
		screenSourceLabel: raw.screenSourceLabel === null ? null : (boundedString(raw.screenSourceLabel, 160) ?? previous.screenSourceLabel),
		activeQuestion: raw.activeQuestion === null ? null : (boundedString(raw.activeQuestion, 600) ?? previous.activeQuestion),
		latestCue: raw.latestCue === null ? null : (boundedString(raw.latestCue, 600) ?? previous.latestCue),
		demoReady,
		updatedAt: Date.now(),
	};
}

function sanitizeHudAction(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("Invalid Mini-HUD action.");
	}
	const type = raw.type;
	if (typeof type !== "string" || !MINI_HUD_ACTIONS.has(type)) {
		throw new Error(`Unsupported Mini-HUD action: ${String(type)}`);
	}
	if (type === "mute" && raw.muted !== undefined) {
		return { type, muted: Boolean(raw.muted) };
	}
	if (type === "open-demo" && typeof raw.jobId === "string" && raw.jobId.trim()) {
		return { type, jobId: raw.jobId.trim().slice(0, 128) };
	}
	return { type };
}

/** Canonical frameless, always-on-top BrowserWindow options for the Mini-HUD. */
function miniHudWindowOptions({
	platform = process.platform,
	preloadPath = path.join(__dirname, "preload.cjs"),
	backgroundColor = "#141414",
} = {}) {
	return {
		width: 360,
		height: 180,
		minWidth: 300,
		minHeight: 140,
		frame: false,
		resizable: true,
		alwaysOnTop: true,
		skipTaskbar: true,
		title: MINI_HUD_TITLE,
		...(platform === "linux" ? { type: "utility" } : {}),
		backgroundColor,
		show: false,
		webPreferences: {
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			preload: preloadPath,
		},
	};
}

function createMiniHudController({
	BrowserWindow,
	trustedAppWindows,
	origin,
	preloadPath = path.join(__dirname, "preload.cjs"),
	getBackgroundColor = () => "#141414",
	platform = process.platform,
	openExternal = () => {},
	reopenMainWindow = null,
} = {}) {
	let hudWindow = null;
	let currentState = defaultHudState();

	function isOpen() {
		return Boolean(hudWindow && !hudWindow.isDestroyed?.());
	}

	function mainWindows() {
		const out = [];
		for (const win of trustedAppWindows ?? []) {
			if (!win || win === hudWindow || win.isDestroyed?.()) continue;
			out.push(win);
		}
		return out;
	}

	function pushStateToHud() {
		if (!isOpen()) return;
		try {
			hudWindow.webContents.send(IPC_CHANNELS.statePush, currentState);
		} catch {
			/* window mid-teardown */
		}
	}

	function open() {
		if (isOpen()) {
			if (hudWindow.isMinimized?.()) hudWindow.restore?.();
			hudWindow.show?.();
			hudWindow.focus?.();
			pushStateToHud();
			return { open: true };
		}
		const opts = miniHudWindowOptions({
			platform,
			preloadPath,
			backgroundColor: getBackgroundColor(),
		});
		const win = new BrowserWindow(opts);
		win.on("page-title-updated", (event) => {
			event.preventDefault();
		});
		hudWindow = win;
		trustedAppWindows?.add(win);

		if (typeof win.setAlwaysOnTop === "function") {
			win.setAlwaysOnTop(true, "floating");
		}
		win.once("closed", () => {
			trustedAppWindows?.delete(win);
			if (hudWindow === win) hudWindow = null;
		});

		win.webContents?.on?.("will-navigate", (event, target) => {
			try {
				if (new URL(target).origin !== origin) {
					event.preventDefault();
					openExternal(target);
				}
			} catch {
				event.preventDefault();
			}
		});
		win.webContents?.setWindowOpenHandler?.(({ url: target }) => {
			if (typeof target === "string") openExternal(target);
			return { action: "deny" };
		});
		win.webContents?.on?.("did-finish-load", () => {
			pushStateToHud();
		});
		win.once("ready-to-show", () => {
			win.show?.();
		});
		void win.loadURL?.(`${origin}${MINI_HUD_PATH}`);
		return { open: true };
	}

	function close() {
		if (isOpen()) {
			hudWindow.close?.();
		}
		hudWindow = null;
		return { open: false };
	}

	function toggle() {
		return isOpen() ? close() : open();
	}

	function focusMain() {
		let target = mainWindows()[0];
		if (!target && typeof reopenMainWindow === "function") {
			target = reopenMainWindow() ?? mainWindows()[0];
		}
		if (!target) return { focused: false };
		if (target.isMinimized?.()) target.restore?.();
		target.show?.();
		target.focus?.();
		return { focused: true };
	}

	function syncState(patch) {
		currentState = sanitizeHudState(patch, currentState);
		pushStateToHud();
		return currentState;
	}

	function getState() {
		return { open: isOpen(), state: currentState };
	}

	function dispatchAction(rawAction) {
		const action = sanitizeHudAction(rawAction);
		if (action.type === "expand-main" || action.type === "open-demo") {
			focusMain();
		}
		for (const win of mainWindows()) {
			try {
				const url = win.webContents?.mainFrame?.url;
				if (typeof url !== "string" || new URL(url).origin !== origin) continue;
				win.webContents.send(IPC_CHANNELS.actionPush, action);
			} catch {
				/* ignore */
			}
		}
		return { ok: true, action };
	}

	function registerIPC({ ipcMain, BrowserWindow: BW = BrowserWindow, trustedAppWindows: trusted = trustedAppWindows, origin: allowedOrigin = origin, trustedSender = defaultTrustedSender }) {
		const requireTrusted = (event) => {
			const win = BW.fromWebContents(event.sender);
			if (!trusted.has(win) || !trustedSender(event, allowedOrigin, BW)) {
				throw new Error("Untrusted desktop request.");
			}
		};
		ipcMain.handle(IPC_CHANNELS.toggle, (event) => {
			requireTrusted(event);
			return toggle();
		});
		ipcMain.handle(IPC_CHANNELS.open, (event) => {
			requireTrusted(event);
			return open();
		});
		ipcMain.handle(IPC_CHANNELS.close, (event) => {
			requireTrusted(event);
			return close();
		});
		ipcMain.handle(IPC_CHANNELS.syncState, (event, patch) => {
			requireTrusted(event);
			return syncState(patch);
		});
		ipcMain.handle(IPC_CHANNELS.getState, (event) => {
			requireTrusted(event);
			return getState();
		});
		ipcMain.handle(IPC_CHANNELS.action, (event, action) => {
			requireTrusted(event);
			return dispatchAction(action);
		});
		ipcMain.handle(IPC_CHANNELS.focusMain, (event) => {
			requireTrusted(event);
			return focusMain();
		});
	}

	function dispose() {
		close();
	}

	return {
		isOpen,
		open,
		close,
		toggle,
		syncState,
		getState,
		dispatchAction,
		focusMain,
		registerIPC,
		dispose,
		get window() { return hudWindow; },
	};
}

module.exports = {
	MINI_HUD_TITLE,
	MINI_HUD_PATH,
	MINI_HUD_ACTIONS,
	IPC_CHANNELS,
	defaultHudState,
	sanitizeHudState,
	sanitizeHudAction,
	miniHudWindowOptions,
	createMiniHudController,
};
