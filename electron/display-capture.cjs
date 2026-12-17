"use strict";
const { trustedSender: defaultTrustedSender } = require("./chatgpt-ipc.cjs");

const PIPEWIRE_FEATURE = "WebRTCPipeWireCapturer";
const DEFAULT_SELECTION_TTL_MS = 15_000;
const THUMBNAIL_SIZE = { width: 320, height: 180 };
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const IPC_CHANNELS = Object.freeze({
	capabilities: "lh:display-capture:capabilities",
	listSources: "lh:display-capture:list-sources",
	selectSource: "lh:display-capture:select-source",
	clearSource: "lh:display-capture:clear-source",
});

/** Enable Chromium's PipeWire capturer on Linux before app.whenReady().
 *  No-op on non-Linux platforms or when commandLine is unavailable. */
function applyLinuxPipeWireSwitch(app, platform = process.platform) {
	if (platform !== "linux") return false;
	if (!app?.commandLine || typeof app.commandLine.appendSwitch !== "function") return false;
	app.commandLine.appendSwitch("enable-features", PIPEWIRE_FEATURE);
	return true;
}

/** Strict loopback origin equality check. Rejects foreign hosts, port
 *  mismatches, non-loopback origins, paths, and malformed values. */
function isDisplayCaptureAllowed(origin, allowedOrigin) {
	if (typeof origin !== "string" || typeof allowedOrigin !== "string") return false;
	if (!origin || origin !== allowedOrigin) return false;
	try {
		const parsed = new URL(origin);
		if (parsed.origin !== origin) return false;
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		return LOOPBACK_HOSTS.has(parsed.hostname);
	} catch {
		return false;
	}
}

/** Whether Electron's `{ useSystemPicker: true }` delegates to a native OS
 *  display picker (Linux Wayland via xdg-desktop-portal, macOS ScreenCaptureKit).
 *  Linux X11 and Windows use the in-app desktopCapturer thumbnail picker. */
function detectSystemPickerSupport({ platform = process.platform, env = process.env } = {}) {
	if (platform === "darwin") return true;
	if (platform === "linux") {
		const waylandDisplay = typeof env?.WAYLAND_DISPLAY === "string" ? env.WAYLAND_DISPLAY.trim() : "";
		const sessionType = typeof env?.XDG_SESSION_TYPE === "string" ? env.XDG_SESSION_TYPE.trim().toLowerCase() : "";
		return Boolean(waylandDisplay) || sessionType === "wayland";
	}
	return false;
}

function extractRequestOrigin(request) {
	if (!request || typeof request !== "object") return null;
	if (request.frame) {
		// Reject subframes: only the main frame at the owned origin may capture.
		if (request.frame.top && request.frame.top !== request.frame) return null;
		if (typeof request.frame.url !== "string" || !request.frame.url) return null;
		let frameOrigin;
		try {
			frameOrigin = new URL(request.frame.url).origin;
		} catch {
			return null;
		}
		if (typeof request.securityOrigin === "string" && request.securityOrigin.length > 0 && request.securityOrigin !== frameOrigin) {
			return null;
		}
		return frameOrigin;
	}
	if (typeof request.securityOrigin === "string" && request.securityOrigin.length > 0) {
		try {
			const parsed = new URL(request.securityOrigin);
			return parsed.origin === request.securityOrigin ? request.securityOrigin : null;
		} catch {
			return null;
		}
	}
	return null;
}

function sanitizeSource(source) {
	if (!source || typeof source.id !== "string" || !source.id) return null;
	const id = source.id;
	const kind = id.startsWith("screen:") ? "screen" : "window";
	const rawName = typeof source.name === "string" ? source.name.trim() : "";
	const name = (rawName || (kind === "screen" ? "Screen" : "Window")).slice(0, 200);
	const displayId = typeof source.display_id === "string" ? source.display_id : "";
	let thumbnailDataUrl = "";
	try {
		if (typeof source.thumbnail?.toDataURL === "function") {
			thumbnailDataUrl = String(source.thumbnail.toDataURL() || "");
		}
	} catch {
		thumbnailDataUrl = "";
	}
	return { id, name, kind, displayId, thumbnailDataUrl };
}

/** Coordinates display-media capture permissions, one-shot source selection
 *  (for platforms without a native OS picker), and trusted-window IPC. */
function createDisplayCaptureController({
	desktopCapturer,
	platform = process.platform,
	env = process.env,
	now = () => Date.now(),
	selectionTtlMs = DEFAULT_SELECTION_TTL_MS,
} = {}) {
	const useSystemPicker = detectSystemPickerSupport({ platform, env });
	let pendingSelection = null;

	function capabilities() {
		const canListSources = typeof desktopCapturer?.getSources === "function";
		return {
			available: useSystemPicker || canListSources,
			platform,
			useSystemPicker,
			canListSources,
		};
	}

	async function listSources() {
		if (typeof desktopCapturer?.getSources !== "function") return [];
		const sources = await desktopCapturer.getSources({
			types: ["screen", "window"],
			thumbnailSize: THUMBNAIL_SIZE,
			fetchWindowIcons: false,
		});
		if (!Array.isArray(sources)) return [];
		return sources.map(sanitizeSource).filter(Boolean);
	}

	function selectSource(sourceId) {
		if (typeof sourceId !== "string" || !sourceId || sourceId.length > 256 || sourceId.trim() !== sourceId || /[\r\n\0]/.test(sourceId)) {
			throw new Error("Invalid display capture source id.");
		}
		const expiresAt = now() + selectionTtlMs;
		pendingSelection = { sourceId, expiresAt };
		return { ok: true, sourceId, expiresAt };
	}

	function clearSelectedSource() {
		pendingSelection = null;
		return { ok: true };
	}

	async function handleDisplayMediaRequest(request, callback, { allowedOrigin } = {}) {
		const deny = () => { callback({}); };
		const requestOrigin = extractRequestOrigin(request);
		if (!isDisplayCaptureAllowed(requestOrigin, allowedOrigin)) {
			deny();
			return;
		}
		const selection = pendingSelection;
		pendingSelection = null;
		if (!selection || now() > selection.expiresAt) {
			deny();
			return;
		}
		if (typeof desktopCapturer?.getSources !== "function") {
			deny();
			return;
		}
		try {
			const sources = await desktopCapturer.getSources({
				types: ["screen", "window"],
				thumbnailSize: { width: 1, height: 1 },
				fetchWindowIcons: false,
			});
			const matched = Array.isArray(sources) ? sources.find((s) => s && s.id === selection.sourceId) : null;
			if (!matched) {
				deny();
				return;
			}
			// Video-only: never grant system audio loopback automatically.
			callback({ video: matched });
		} catch {
			deny();
		}
	}

	function registerIPC({ ipcMain, BrowserWindow, trustedAppWindows, origin, trustedSender = defaultTrustedSender }) {
		const requireTrusted = (event) => {
			const win = BrowserWindow.fromWebContents(event.sender);
			if (!trustedAppWindows.has(win) || !trustedSender(event, origin, BrowserWindow)) {
				throw new Error("Untrusted desktop request.");
			}
		};
		ipcMain.handle(IPC_CHANNELS.capabilities, (event) => {
			requireTrusted(event);
			return capabilities();
		});
		ipcMain.handle(IPC_CHANNELS.listSources, (event) => {
			requireTrusted(event);
			return listSources();
		});
		ipcMain.handle(IPC_CHANNELS.selectSource, (event, sourceId) => {
			requireTrusted(event);
			return selectSource(sourceId);
		});
		ipcMain.handle(IPC_CHANNELS.clearSource, (event) => {
			requireTrusted(event);
			return clearSelectedSource();
		});
	}

	return {
		capabilities,
		listSources,
		selectSource,
		clearSelectedSource,
		handleDisplayMediaRequest,
		registerIPC,
	};
}

module.exports = {
	PIPEWIRE_FEATURE,
	DEFAULT_SELECTION_TTL_MS,
	IPC_CHANNELS,
	applyLinuxPipeWireSwitch,
	isDisplayCaptureAllowed,
	detectSystemPickerSupport,
	createDisplayCaptureController,
};
