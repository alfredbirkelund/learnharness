"use strict";
const os = require("node:os");
const { trustedSender: defaultTrustedSender } = require("./chatgpt-ipc.cjs");

const DEFAULT_SELECTION_TTL_MS = 15_000;
const THUMBNAIL_SIZE = { width: 320, height: 180 };
const ZERO_THUMBNAIL_SIZE = { width: 0, height: 0 };
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
// macOS 15.0 (Sequoia) corresponds to Darwin kernel major version 24.
// Electron 44's `{ useSystemPicker: true }` is available only on macOS 15+.
// On Linux, Chromium 152 (Electron 44) enables PipeWire capture natively
// without overriding `--enable-features`; calling `desktopCapturer.getSources`
// under Wayland opens the single native xdg-desktop-portal picker directly.
const MACOS_SYSTEM_PICKER_DARWIN_MAJOR = 24;

const IPC_CHANNELS = Object.freeze({
	capabilities: "lh:display-capture:capabilities",
	listSources: "lh:display-capture:list-sources",
	selectSource: "lh:display-capture:select-source",
	clearSource: "lh:display-capture:clear-source",
});

/** Normalize an origin string (accepting an optional single trailing slash as
 *  emitted by Chromium/Electron 44 GURL::spec()). Rejects non-HTTP(S) schemes,
 *  paths, queries, hashes, credentials, opaque "null" origins, and malformed input. */
function normalizeOrigin(raw) {
	if (typeof raw !== "string" || raw.length === 0) return null;
	if (raw.trim() !== raw || raw.includes("?") || raw.includes("#") || raw.includes("\\") || raw.includes("@")) return null;
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	if (!raw.toLowerCase().startsWith(`${parsed.protocol}//`)) return null;
	if (parsed.username !== "" || parsed.password !== "") return null;
	if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
	if (!parsed.origin || parsed.origin === "null") return null;
	const afterScheme = raw.slice(parsed.protocol.length + 2);
	const slashIndex = afterScheme.indexOf("/");
	if (slashIndex !== -1 && slashIndex !== afterScheme.length - 1) return null;
	return parsed.origin;
}

function extractUrlOrigin(rawUrl) {
	if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (!parsed.origin || parsed.origin === "null") return null;
		return parsed.origin;
	} catch {
		return null;
	}
}

/** Strict loopback origin equality check (with Electron 44 trailing-slash
 *  normalization). Rejects foreign hosts, port mismatches, non-loopback
 *  origins, paths, and malformed values. */
function isDisplayCaptureAllowed(origin, allowedOrigin) {
	const normalizedOrigin = normalizeOrigin(origin);
	const normalizedAllowed = normalizeOrigin(allowedOrigin);
	if (!normalizedOrigin || !normalizedAllowed || normalizedOrigin !== normalizedAllowed) return false;
	try {
		const parsed = new URL(normalizedOrigin);
		return LOOPBACK_HOSTS.has(parsed.hostname);
	} catch {
		return false;
	}
}

function parseMajorVersion(release) {
	if (typeof release !== "string") return NaN;
	const match = /^(\d+)/.exec(release.trim());
	return match ? Number.parseInt(match[1], 10) : NaN;
}

function isWaylandSession(platform, env) {
	if (platform !== "linux") return false;
	const waylandDisplay = typeof env?.WAYLAND_DISPLAY === "string" ? env.WAYLAND_DISPLAY.trim() : "";
	const sessionType = typeof env?.XDG_SESSION_TYPE === "string" ? env.XDG_SESSION_TYPE.trim().toLowerCase() : "";
	return Boolean(waylandDisplay) || sessionType === "wayland";
}

/** Select the display-capture picker strategy for the host OS/session:
 *  - "macos-system-picker": macOS 15+ (Darwin >= 24) via `{ useSystemPicker: true }`
 *  - "wayland-portal": Linux Wayland via single xdg-desktop-portal `getSources`
 *  - "in-app-picker": Linux X11, Windows, and macOS < 15 via thumbnail list + one-shot selection */
function detectPickerStrategy({ platform = process.platform, env = process.env, release = os.release() } = {}) {
	if (platform === "darwin") {
		const major = parseMajorVersion(release);
		return Number.isFinite(major) && major >= MACOS_SYSTEM_PICKER_DARWIN_MAJOR
			? "macos-system-picker"
			: "in-app-picker";
	}
	if (isWaylandSession(platform, env)) {
		return "wayland-portal";
	}
	return "in-app-picker";
}

/** Whether Electron 44's `{ useSystemPicker: true }` option is supported on this
 *  platform (macOS 15.0+ / Darwin kernel major >= 24 only). */
function detectSystemPickerSupport({ platform = process.platform, env = process.env, release = os.release() } = {}) {
	return detectPickerStrategy({ platform, env, release }) === "macos-system-picker";
}

function extractRequestOrigin(request) {
	if (!request || typeof request !== "object") return null;
	const frame = request.frame;
	if (!frame || typeof frame !== "object") return null;
	if (frame.detached === true) return null;
	if (typeof frame.isDestroyed === "function" && frame.isDestroyed()) return null;
	// Fail closed: main frame only (must NOT pass when frame.top is null/undefined).
	if (frame.top !== frame) return null;

	// Fail closed on missing/opaque securityOrigin (e.g. sandboxed iframe).
	const securityOrigin = normalizeOrigin(request.securityOrigin);
	if (!securityOrigin) return null;

	const frameUrlOrigin = extractUrlOrigin(frame.url);
	if (!frameUrlOrigin || frameUrlOrigin !== securityOrigin) return null;

	if (frame.origin !== undefined) {
		const frameOrigin = normalizeOrigin(frame.origin);
		if (!frameOrigin || frameOrigin !== securityOrigin) return null;
	}

	return securityOrigin;
}

function isTrustedWindow(win, trustedAppWindows) {
	if (!win || !trustedAppWindows || !trustedAppWindows.has(win)) return false;
	if (typeof win.isDestroyed === "function" && win.isDestroyed()) return false;
	return true;
}

function isMainFrameOriginAllowed(wc, allowedOrigin) {
	if (wc?.mainFrame?.url !== undefined && !isDisplayCaptureAllowed(extractUrlOrigin(wc.mainFrame.url), allowedOrigin)) {
		return false;
	}
	if (wc?.mainFrame?.origin !== undefined && !isDisplayCaptureAllowed(wc.mainFrame.origin, allowedOrigin)) {
		return false;
	}
	return true;
}

/** Strict permission request guard for display-capture (closes subframe and
 *  sandboxed-iframe bypasses, including when macOS 15+ useSystemPicker bypasses
 *  the JS display-media request handler). */
function isDisplayCapturePermissionRequestAllowed({ wc, details, allowedOrigin, BrowserWindow, trustedAppWindows }) {
	if (!wc || !BrowserWindow || typeof BrowserWindow.fromWebContents !== "function") return false;
	const win = BrowserWindow.fromWebContents(wc);
	if (!isTrustedWindow(win, trustedAppWindows)) return false;
	if (!details || typeof details !== "object" || details.isMainFrame !== true) return false;
	const reqOrigin = extractUrlOrigin(details.requestingUrl);
	if (!isDisplayCaptureAllowed(reqOrigin, allowedOrigin)) return false;
	if (details.securityOrigin !== undefined && !isDisplayCaptureAllowed(details.securityOrigin, allowedOrigin)) return false;
	if (!isMainFrameOriginAllowed(wc, allowedOrigin)) return false;
	return true;
}

/** Strict permission check guard for display-capture (normalizes Electron 44
 *  GURL::spec() trailing-slash origins and enforces trusted window + main frame
 *  + strict loopback origin). */
function isDisplayCapturePermissionCheckAllowed({ wc, origin, details, allowedOrigin, BrowserWindow, trustedAppWindows }) {
	if (!wc || !BrowserWindow || typeof BrowserWindow.fromWebContents !== "function") return false;
	const win = BrowserWindow.fromWebContents(wc);
	if (!isTrustedWindow(win, trustedAppWindows)) return false;
	if (!isDisplayCaptureAllowed(origin, allowedOrigin)) return false;
	if (!details || typeof details !== "object" || details.isMainFrame !== true) return false;
	if (details.securityOrigin !== undefined && !isDisplayCaptureAllowed(details.securityOrigin, allowedOrigin)) return false;
	if (details.requestingUrl !== undefined && !isDisplayCaptureAllowed(extractUrlOrigin(details.requestingUrl), allowedOrigin)) return false;
	if (details.embeddingOrigin !== undefined && details.embeddingOrigin !== "" && !isDisplayCaptureAllowed(details.embeddingOrigin, allowedOrigin)) return false;
	if (!isMainFrameOriginAllowed(wc, allowedOrigin)) return false;
	return true;
}

function findTrustedWindowForFrame(frame, trustedAppWindows) {
	if (!frame || !trustedAppWindows) return null;
	for (const win of trustedAppWindows) {
		if (!isTrustedWindow(win, trustedAppWindows)) continue;
		const wc = win.webContents;
		if (!wc || (typeof wc.isDestroyed === "function" && wc.isDestroyed())) continue;
		const mainFrame = wc.mainFrame;
		if (!mainFrame) continue;
		if (mainFrame === frame) return win;
		if (
			typeof frame.frameTreeNodeId === "number" &&
			typeof mainFrame.frameTreeNodeId === "number" &&
			frame.frameTreeNodeId === mainFrame.frameTreeNodeId
		) {
			return win;
		}
		if (
			typeof frame.processId === "number" &&
			typeof frame.routingId === "number" &&
			typeof mainFrame.processId === "number" &&
			typeof mainFrame.routingId === "number" &&
			frame.processId === mainFrame.processId &&
			frame.routingId === mainFrame.routingId
		) {
			return win;
		}
	}
	return null;
}

function getSenderKey(webContents) {
	if (!webContents) return null;
	return typeof webContents.id === "number" ? webContents.id : webContents;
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

/** Coordinates display-media capture permissions, per-window one-shot source
 *  selection (for platforms using the in-app picker), Wayland portal delegation,
 *  and trusted-window IPC. */
function createDisplayCaptureController({
	desktopCapturer,
	platform = process.platform,
	env = process.env,
	release = os.release(),
	now = () => Date.now(),
	selectionTtlMs = DEFAULT_SELECTION_TTL_MS,
} = {}) {
	const pickerStrategy = detectPickerStrategy({ platform, env, release });
	const isMacSystemPicker = pickerStrategy === "macos-system-picker";
	const isWaylandPortal = pickerStrategy === "wayland-portal";
	const handlerOptions = Object.freeze({ useSystemPicker: isMacSystemPicker });
	const pendingSelections = new Map();

	function capabilities() {
		const hasDesktopCapturer = typeof desktopCapturer?.getSources === "function";
		const canListSources = pickerStrategy === "in-app-picker" && hasDesktopCapturer;
		return {
			available: isMacSystemPicker || hasDesktopCapturer,
			platform,
			useSystemPicker: isMacSystemPicker || isWaylandPortal,
			pickerStrategy,
			canListSources,
		};
	}

	async function listSources() {
		// Never enumerate sources on Wayland (avoids triggering a duplicate
		// xdg-desktop-portal prompt) or macOS 15+ (uses native ScreenCaptureKit).
		if (pickerStrategy !== "in-app-picker") return [];
		if (typeof desktopCapturer?.getSources !== "function") return [];
		const sources = await desktopCapturer.getSources({
			types: ["screen", "window"],
			thumbnailSize: THUMBNAIL_SIZE,
			fetchWindowIcons: false,
		});
		if (!Array.isArray(sources)) return [];
		return sources.map(sanitizeSource).filter(Boolean);
	}

	function selectSource(sourceId, senderKey) {
		if (senderKey === undefined || senderKey === null) {
			throw new Error("Invalid display capture sender.");
		}
		if (typeof sourceId !== "string" || !sourceId || sourceId.length > 256 || sourceId.trim() !== sourceId || /[\r\n\0]/.test(sourceId)) {
			throw new Error("Invalid display capture source id.");
		}
		const expiresAt = now() + selectionTtlMs;
		pendingSelections.set(senderKey, { sourceId, expiresAt });
		return { ok: true, sourceId, expiresAt };
	}

	function clearSelectedSource(senderKey) {
		if (senderKey === undefined || senderKey === null) {
			pendingSelections.clear();
		} else {
			pendingSelections.delete(senderKey);
		}
		return { ok: true };
	}

	async function handleDisplayMediaRequest(request, callback, { allowedOrigin, trustedAppWindows } = {}) {
		let settled = false;
		const respond = (streams) => {
			if (settled) return;
			settled = true;
			callback(streams);
		};

		if (request?.videoRequested !== true) {
			respond(null);
			return;
		}
		const requestOrigin = extractRequestOrigin(request);
		if (!isDisplayCaptureAllowed(requestOrigin, allowedOrigin)) {
			respond(null);
			return;
		}
		const trustedWin = findTrustedWindowForFrame(request.frame, trustedAppWindows);
		if (!trustedWin) {
			respond(null);
			return;
		}
		const normalizedAllowed = normalizeOrigin(allowedOrigin);
		const isStillTrusted = () =>
			isTrustedWindow(trustedWin, trustedAppWindows) &&
			!(typeof trustedWin.webContents?.isDestroyed === "function" && trustedWin.webContents.isDestroyed()) &&
			extractRequestOrigin(request) === normalizedAllowed &&
			isMainFrameOriginAllowed(trustedWin.webContents, normalizedAllowed);

		if (isWaylandPortal) {
			if (typeof desktopCapturer?.getSources !== "function") {
				respond(null);
				return;
			}
			let sources;
			try {
				sources = await desktopCapturer.getSources({
					types: ["screen", "window"],
					thumbnailSize: ZERO_THUMBNAIL_SIZE,
					fetchWindowIcons: false,
				});
			} catch {
				respond(null);
				return;
			}
			if (!isStillTrusted()) {
				respond(null);
				return;
			}
			const picked = Array.isArray(sources) ? sources[0] ?? null : null;
			if (!picked) {
				respond(null);
				return;
			}
			// Video-only: never grant system audio loopback automatically.
			respond({ video: picked });
			return;
		}

		const senderKey = getSenderKey(trustedWin.webContents);
		const selection = senderKey !== null ? (pendingSelections.get(senderKey) ?? null) : null;
		if (senderKey !== null) pendingSelections.delete(senderKey);
		if (!selection || now() > selection.expiresAt) {
			respond(null);
			return;
		}
		if (typeof desktopCapturer?.getSources !== "function") {
			respond(null);
			return;
		}
		let sources;
		try {
			sources = await desktopCapturer.getSources({
				types: ["screen", "window"],
				thumbnailSize: ZERO_THUMBNAIL_SIZE,
				fetchWindowIcons: false,
			});
		} catch {
			respond(null);
			return;
		}
		if (!isStillTrusted()) {
			respond(null);
			return;
		}
		const matched = Array.isArray(sources) ? sources.find((s) => s && s.id === selection.sourceId) : null;
		if (!matched) {
			respond(null);
			return;
		}
		// Video-only: never grant system audio loopback automatically.
		respond({ video: matched });
	}

	function registerIPC({ ipcMain, BrowserWindow, trustedAppWindows, origin, trustedSender = defaultTrustedSender }) {
		const requireTrusted = (event) => {
			if (!isDisplayCaptureAllowed(origin, origin)) {
				throw new Error("Untrusted desktop request.");
			}
			const win = BrowserWindow.fromWebContents(event.sender);
			if (!isTrustedWindow(win, trustedAppWindows) || !trustedSender(event, origin, BrowserWindow)) {
				throw new Error("Untrusted desktop request.");
			}
			return win;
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
			return selectSource(sourceId, getSenderKey(event.sender));
		});
		ipcMain.handle(IPC_CHANNELS.clearSource, (event) => {
			requireTrusted(event);
			return clearSelectedSource(getSenderKey(event.sender));
		});
	}

	return {
		pickerStrategy,
		handlerOptions,
		capabilities,
		listSources,
		selectSource,
		clearSelectedSource,
		handleDisplayMediaRequest,
		registerIPC,
	};
}

module.exports = {
	DEFAULT_SELECTION_TTL_MS,
	IPC_CHANNELS,
	normalizeOrigin,
	isDisplayCaptureAllowed,
	isDisplayCapturePermissionRequestAllowed,
	isDisplayCapturePermissionCheckAllowed,
	detectPickerStrategy,
	detectSystemPickerSupport,
	createDisplayCaptureController,
};
