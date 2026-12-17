/*
 * Preload (2026-09-17, narrow-window wave): the ONLY bridge between the
 * sandboxed renderer and the main process. contextIsolation + sandbox are
 * on (electron/main.cjs), so this file is the renderer's entire access to
 * Electron — keep it a minimal, explicit API surface.
 *
 *   window.lh.platform — read-only OS identity for native window-control
 *   gutters (darwin: left traffic lights; win32/linux: right overlay).
 *
 *   window.lh.expandWindow() — widen to the sidebar auto-close threshold
 *   (928px); an optional minimumCssWidth instead requests a zoom-adjusted
 *   companion minimum, capped to the display. Neither form shrinks.
 *
 *   window.lh.onZoom(cb) / window.lh.getZoom() — the zoom truth (owner
 *   round 7, 2026-10-05): every ⌘±/⌘0 change arrives as "lh:zoom" with
 *   the new factor; getZoom covers the first-paint race. The renderer
 *   publishes it as --lh-zoom so physical-constant lengths (the traffic-
 *   light gutter) can divide by it.
 *
 *   window.lh.onUpdateStatus(cb) / window.lh.installUpdate() — the
 *   auto-update channel (Wave C, 2026-10-10): "lh:update-status" pushes
 *   {status, version, revision} on updater events; installUpdate asks main
 *   to kill the server and quit-and-install. getUpdateState retrieves the
 *   snapshot for a late subscriber; checkForUpdates requests a manual
 *   check (including download/install-on-quit, even with automatic checks OFF).
 *
 *   window.lh.onOpenSettings(cb) — menu navigation, buffered until React
 *   subscribes after a window is reopened. Browser builds have no bridge.
 *
 *   window.lh.setAppearance(a) — the active theme's { mode, background }
 *   (theme wave, 2026-11-04): main sets nativeTheme.themeSource and
 *   repaints the native window background / control overlay to match.
 *
 *   window.lh.displayCapture — opt-in desktop display/window capture bridge:
 *   capabilities(), listSources(), selectSource(id), clearSelectedSource().
 *
 *   window.lh.wakeWord — offline sherpa-onnx wake-word engine + global PTT:
 *   status(), start(), stop(), feedPcm(), setPhrase(), setPttShortcut(),
 *   onDetected(), onPtt().
 *
 *   window.lh.miniHud — floating always-on-top Mini-HUD window bridge:
 *   toggle(), open(), close(), syncState(), getState(), action(), focusMain(),
 *   onState(), onAction().
 *
 * Channel names are mirrored in Electron main handlers — keep them in sync.
 */
const { contextBridge, ipcRenderer, webUtils } = require("electron");

let openSettingsListener = null;
let pendingOpenSettings = null;
ipcRenderer.on("lh:open-settings", (_event, section) => {
	if (openSettingsListener) openSettingsListener(section);
	else pendingOpenSettings = section;
});

contextBridge.exposeInMainWorld("lh", {
	platform: process.platform,
	takeStartupMessage: () => ipcRenderer.invoke("lh:startup-message:take"),
	dismissStartupMessage: (id) => ipcRenderer.invoke("lh:startup-message:dismiss", id),
	// Resolve only a renderer-supplied, OS-backed File. No filesystem API,
	// uploads, copies, or DOM File IPC to main; sandbox/isolation stay on.
	getPathForFile: (file) => webUtils.getPathForFile(file),
	chooseAttachmentFolder: () => ipcRenderer.invoke("lh:attachment:pick", "folder"),
	openPluginsFolder: () => ipcRenderer.invoke("lh:plugins:open-folder"),
	displayCapture: {
		capabilities: () => ipcRenderer.invoke("lh:display-capture:capabilities"),
		listSources: () => ipcRenderer.invoke("lh:display-capture:list-sources"),
		selectSource: (sourceId) => ipcRenderer.invoke("lh:display-capture:select-source", sourceId),
		clearSelectedSource: () => ipcRenderer.invoke("lh:display-capture:clear-source"),
	},
	wakeWord: {
		status: () => ipcRenderer.invoke("lh:wake-word:status"),
		start: (options) => ipcRenderer.invoke("lh:wake-word:start", options),
		stop: () => ipcRenderer.invoke("lh:wake-word:stop"),
		feedPcm: (pcm) => ipcRenderer.invoke("lh:wake-word:feed-pcm", pcm),
		setPhrase: (phrase) => ipcRenderer.invoke("lh:wake-word:set-phrase", phrase),
		setPttShortcut: (shortcut) => ipcRenderer.invoke("lh:wake-word:set-ptt-shortcut", shortcut),
		onDetected: (cb) => {
			const listener = (_event, payload) => cb(payload);
			ipcRenderer.on("lh:wake-word:detected", listener);
			return () => ipcRenderer.removeListener("lh:wake-word:detected", listener);
		},
		onPtt: (cb) => {
			const listener = (_event, payload) => cb(payload);
			ipcRenderer.on("lh:wake-word:ptt", listener);
			return () => ipcRenderer.removeListener("lh:wake-word:ptt", listener);
		},
	},
	miniHud: {
		toggle: () => ipcRenderer.invoke("lh:hud:toggle"),
		open: () => ipcRenderer.invoke("lh:hud:open"),
		close: () => ipcRenderer.invoke("lh:hud:close"),
		syncState: (patch) => ipcRenderer.invoke("lh:hud:sync-state", patch),
		getState: () => ipcRenderer.invoke("lh:hud:get-state"),
		action: (action) => ipcRenderer.invoke("lh:hud:action", action),
		focusMain: () => ipcRenderer.invoke("lh:hud:focus-main"),
		onState: (cb) => {
			const listener = (_event, state) => cb(state);
			ipcRenderer.on("lh:hud:state", listener);
			return () => ipcRenderer.removeListener("lh:hud:state", listener);
		},
		onAction: (cb) => {
			const listener = (_event, action) => cb(action);
			ipcRenderer.on("lh:hud:action", listener);
			return () => ipcRenderer.removeListener("lh:hud:action", listener);
		},
	},
	// Host-owned preferences only. Main checks the exact sender and key/codec.
	uiPreferences: {
		// One cached snapshot per renderer document, before any layout action.
		read: key => {
			const result = ipcRenderer.sendSync("lh:ui-preferences:read", key);
			if (result?.ok !== true) throw new Error("UI preference profile unavailable.");
			return result.value;
		},
		write: (key, raw) => ipcRenderer.invoke("lh:ui-preferences:write", key, raw),
	},
	...(process.argv?.includes("--lh-web-subscriptions") ? {
		subscriptionTransport: "web",
		openSubscriptionBrowser: (action) => ipcRenderer.invoke("lh:subscriptions:web-browser", action),
	} : {}),
	chatgpt: {
		status: () => ipcRenderer.invoke("lh:chatgpt:control", { op: "status" }),
		login: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "login", id }),
		cancel: () => ipcRenderer.invoke("lh:chatgpt:control", { op: "cancel" }),
		select: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "select", id }),
		disconnect: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "disconnect", id }),
		logout: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "logout", id }),
		consent: (enabled) => ipcRenderer.invoke("lh:chatgpt:control", { op: "consent", enabled }),
		onChange: (cb) => {
			const listener = (_event, notifyCatalogReaders) => cb(notifyCatalogReaders);
			ipcRenderer.on("lh:chatgpt:changed", listener);
			return () => ipcRenderer.removeListener("lh:chatgpt:changed", listener);
		},
	},
	subscriptions: {
		status: () => ipcRenderer.invoke("lh:subscriptions:control", { op: "status" }),
		login: (providerId, enabled) => ipcRenderer.invoke("lh:subscriptions:control", { op: "login", providerId, enabled }),
		cancel: (providerId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "cancel", providerId }),
		respond: (providerId, attemptId, promptId, value) => ipcRenderer.invoke("lh:subscriptions:control", { op: "respond", providerId, attemptId, promptId, value }),
		open: (providerId, attemptId, actionId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "open", providerId, attemptId, actionId }),
		retry: (providerId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "retry", providerId }),
		disconnect: (providerId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "disconnect", providerId }),
		consent: (providerId, enabled) => ipcRenderer.invoke("lh:subscriptions:control", { op: "consent", providerId, enabled }),
		onChange: (cb) => {
			const listener = () => cb();
			ipcRenderer.on("lh:subscriptions:changed", listener);
			return () => ipcRenderer.removeListener("lh:subscriptions:changed", listener);
		},
	},
	sync: {
		status: () => ipcRenderer.invoke("lh:sync:status"),
		openExternalAuth: (targetUrl) => ipcRenderer.invoke("lh:sync:open-external-auth", targetUrl),
		onReloaded: (cb) => {
			const listener = (_event, info) => cb(info);
			ipcRenderer.on("lh:sync:reloaded", listener);
			return () => ipcRenderer.removeListener("lh:sync:reloaded", listener);
		},
	},
	expandWindow: (minimumCssWidth) => minimumCssWidth === undefined ? ipcRenderer.send("lh:expand-window") : ipcRenderer.send("lh:expand-window", minimumCssWidth),
	setAppearance: (a) => ipcRenderer.send("lh:appearance", a),
	onZoom: (cb) => {
		const listener = (_event, factor) => cb(factor);
		ipcRenderer.on("lh:zoom", listener);
		return () => ipcRenderer.removeListener("lh:zoom", listener);
	},
	getZoom: () => ipcRenderer.invoke("lh:zoom:get"),
	onUpdateStatus: (cb) => {
		const listener = (_event, status) => cb(status);
		ipcRenderer.on("lh:update-status", listener);
		return () => ipcRenderer.removeListener("lh:update-status", listener);
	},
	installUpdate: () => ipcRenderer.send("lh:update-install"),
	getUpdateState: () => ipcRenderer.invoke("lh:update:get"),
	checkForUpdates: () => ipcRenderer.invoke("lh:update:check"),
	onOpenSettings: (cb) => {
		openSettingsListener = cb;
		if (pendingOpenSettings !== null) {
			const section = pendingOpenSettings;
			pendingOpenSettings = null;
			cb(section);
		}
		return () => {
			if (openSettingsListener === cb) openSettingsListener = null;
		};
	},
});
