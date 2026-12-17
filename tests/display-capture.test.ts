import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, runInContext, runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const {
	PIPEWIRE_FEATURE,
	IPC_CHANNELS,
	applyLinuxPipeWireSwitch,
	isDisplayCaptureAllowed,
	detectSystemPickerSupport,
	createDisplayCaptureController,
} = require("../electron/display-capture.cjs");

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);
const preloadSource = readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");

describe("display-capture Linux PipeWire switch", () => {
	it("appends WebRTCPipeWireCapturer on Linux only and skips macOS/Windows", () => {
		const calls: Array<[string, string]> = [];
		const app = { commandLine: { appendSwitch: (key: string, value: string) => calls.push([key, value]) } };

		assert.equal(applyLinuxPipeWireSwitch(app, "darwin"), false);
		assert.equal(applyLinuxPipeWireSwitch(app, "win32"), false);
		assert.equal(applyLinuxPipeWireSwitch(app, "freebsd"), false);
		assert.deepEqual(calls, []);

		assert.equal(applyLinuxPipeWireSwitch(app, "linux"), true);
		assert.deepEqual(calls, [["enable-features", PIPEWIRE_FEATURE]]);
		assert.equal(PIPEWIRE_FEATURE, "WebRTCPipeWireCapturer");
	});

	it("handles missing commandLine safely without throwing", () => {
		assert.equal(applyLinuxPipeWireSwitch({}, "linux"), false);
		assert.equal(applyLinuxPipeWireSwitch(null, "linux"), false);
	});
});

describe("display-capture system picker detection", () => {
	it("returns true on Linux Wayland and macOS, false on X11 and Windows", () => {
		assert.equal(detectSystemPickerSupport({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-1" } }), true);
		assert.equal(detectSystemPickerSupport({ platform: "linux", env: { XDG_SESSION_TYPE: "wayland" } }), true);
		assert.equal(detectSystemPickerSupport({ platform: "linux", env: { XDG_SESSION_TYPE: "WAYLAND" } }), true);
		assert.equal(detectSystemPickerSupport({ platform: "linux", env: { XDG_SESSION_TYPE: "x11" } }), false);
		assert.equal(detectSystemPickerSupport({ platform: "linux", env: { WAYLAND_DISPLAY: "   ", XDG_SESSION_TYPE: "x11" } }), false);
		assert.equal(detectSystemPickerSupport({ platform: "linux", env: {} }), false);

		assert.equal(detectSystemPickerSupport({ platform: "darwin", env: {} }), true);
		assert.equal(detectSystemPickerSupport({ platform: "win32", env: {} }), false);
		assert.equal(detectSystemPickerSupport({ platform: "win32", env: { WAYLAND_DISPLAY: "wayland-0" } }), false);
	});
});

describe("display-capture origin policy", () => {
	it("allows exact matching loopback origins and rejects foreign, non-loopback, or malformed origins", () => {
		for (const origin of ["http://127.0.0.1:41234", "http://localhost:3000", "http://[::1]:3000", "https://127.0.0.1:8443"]) {
			assert.equal(isDisplayCaptureAllowed(origin, origin), true, origin);
		}
		const rejected: Array<[unknown, unknown]> = [
			["http://127.0.0.1:41235", "http://127.0.0.1:41234"],
			["http://localhost:41234", "http://127.0.0.1:41234"],
			["https://127.0.0.1:41234", "http://127.0.0.1:41234"],
			["http://127.0.0.1:41234/", "http://127.0.0.1:41234"],
			["http://127.0.0.1:41234/chat", "http://127.0.0.1:41234"],
			["https://example.com", "https://example.com"],
			["http://192.168.1.10:3000", "http://192.168.1.10:3000"],
			["file://", "file://"],
			["not-a-url", "not-a-url"],
			["", "http://127.0.0.1:41234"],
			[null, "http://127.0.0.1:41234"],
			[undefined, "http://127.0.0.1:41234"],
		];
		for (const [origin, allowed] of rejected) {
			assert.equal(isDisplayCaptureAllowed(origin, allowed), false, `${String(origin)} vs ${String(allowed)}`);
		}
	});
});

describe("display-capture controller", () => {
	const allowedOrigin = "http://127.0.0.1:43210";

	function createSources() {
		return [
			{
				id: "screen:0:0",
				name: "  Entire Screen 1  ",
				display_id: "69733248",
				thumbnail: { toDataURL: () => "data:image/png;base64,SCREEN0" },
				appIcon: { toDataURL: () => "should-not-leak" },
				internalHandle: 999,
			},
			{
				id: "window:101:0",
				name: "LibreOffice Calc — model.xlsx",
				display_id: "",
				thumbnail: { toDataURL: () => "data:image/png;base64,WIN101" },
			},
			{
				id: "window:102:0",
				name: "",
				display_id: "",
				thumbnail: { toDataURL: () => { throw new Error("empty thumbnail"); } },
			},
		];
	}

	it("lists sanitized sources with bounded thumbnail options and no raw Electron fields", async () => {
		const rawSources = createSources();
		const requests: unknown[] = [];
		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async (opts: unknown) => {
					requests.push(opts);
					return rawSources;
				},
			},
			platform: "win32",
			env: {},
		});

		const listed = await controller.listSources();
		assert.deepEqual(requests, [{ types: ["screen", "window"], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false }]);
		assert.deepEqual(listed, [
			{ id: "screen:0:0", name: "Entire Screen 1", kind: "screen", displayId: "69733248", thumbnailDataUrl: "data:image/png;base64,SCREEN0" },
			{ id: "window:101:0", name: "LibreOffice Calc — model.xlsx", kind: "window", displayId: "", thumbnailDataUrl: "data:image/png;base64,WIN101" },
			{ id: "window:102:0", name: "Window", kind: "window", displayId: "", thumbnailDataUrl: "" },
		]);
		assert.deepEqual(Object.keys(listed[0]!).sort(), ["displayId", "id", "kind", "name", "thumbnailDataUrl"]);
	});

	it("enforces one-shot selection, TTL expiry, clearSelectedSource, and video-only callback", async () => {
		let clock = 10_000;
		const rawSources = createSources();
		let getSourceCalls = 0;
		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async () => {
					getSourceCalls++;
					return rawSources;
				},
			},
			platform: "win32",
			env: {},
			now: () => clock,
			selectionTtlMs: 15_000,
		});

		const mainFrame: { url: string; top?: unknown } = { url: `${allowedOrigin}/chat/abc` };
		mainFrame.top = mainFrame;
		const request = { frame: mainFrame, securityOrigin: allowedOrigin, videoRequested: true, audioRequested: true };

		// No selection -> denied without querying sources.
		const deniedEmpty: unknown[] = [];
		await controller.handleDisplayMediaRequest(request, (res: unknown) => deniedEmpty.push(res), { allowedOrigin });
		assert.deepEqual(deniedEmpty, [{}]);
		assert.equal(getSourceCalls, 0);

		// Invalid source IDs reject synchronously.
		for (const bad of ["", "   ", " screen:0:0", "screen:0:0\n", "a\0b", null, 123, "x".repeat(257)]) {
			assert.throws(() => controller.selectSource(bad), /Invalid display capture source id/);
		}

		// Valid selection grants video-only matched source, then consumes one-shot state.
		const selected = controller.selectSource("window:101:0");
		assert.deepEqual(selected, { ok: true, sourceId: "window:101:0", expiresAt: 25_000 });

		const granted: Array<Record<string, unknown>> = [];
		await controller.handleDisplayMediaRequest(request, (res: Record<string, unknown>) => granted.push(res), { allowedOrigin });
		assert.equal(granted.length, 1);
		assert.deepEqual(Object.keys(granted[0]!), ["video"]);
		assert.equal(granted[0]!.video, rawSources[1]);
		assert.equal(Object.hasOwn(granted[0]!, "audio"), false);
		assert.equal(getSourceCalls, 1);

		// One-shot: second request without re-selecting is denied.
		const replay: unknown[] = [];
		await controller.handleDisplayMediaRequest(request, (res: unknown) => replay.push(res), { allowedOrigin });
		assert.deepEqual(replay, [{}]);
		assert.equal(getSourceCalls, 1);

		// TTL expiration denies cleanly.
		controller.selectSource("screen:0:0");
		clock = 25_001;
		const expired: unknown[] = [];
		await controller.handleDisplayMediaRequest(request, (res: unknown) => expired.push(res), { allowedOrigin });
		assert.deepEqual(expired, [{}]);
		assert.equal(getSourceCalls, 1);

		// clearSelectedSource revokes selection before request.
		controller.selectSource("screen:0:0");
		assert.deepEqual(controller.clearSelectedSource(), { ok: true });
		const cleared: unknown[] = [];
		await controller.handleDisplayMediaRequest(request, (res: unknown) => cleared.push(res), { allowedOrigin });
		assert.deepEqual(cleared, [{}]);

		// Source no longer present -> denied.
		controller.selectSource("window:999:0");
		const missing: unknown[] = [];
		await controller.handleDisplayMediaRequest(request, (res: unknown) => missing.push(res), { allowedOrigin });
		assert.deepEqual(missing, [{}]);
	});

	it("handleDisplayMediaRequest strictly rejects untrusted origins and subframes", async () => {
		let getSourceCalls = 0;
		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async () => {
					getSourceCalls++;
					return createSources();
				},
			},
			platform: "win32",
		});

		const topFrame: { url: string; top?: unknown } = { url: `${allowedOrigin}/` };
		topFrame.top = topFrame;
		const subFrame = { url: `${allowedOrigin}/embed`, top: topFrame };

		const untrustedRequests = [
			{ frame: { url: "https://evil.example/", top: null }, securityOrigin: "https://evil.example" },
			{ frame: { url: "http://127.0.0.1:9999/", top: null }, securityOrigin: "http://127.0.0.1:9999" },
			{ frame: subFrame, securityOrigin: allowedOrigin },
			{ frame: topFrame, securityOrigin: "https://evil.example" },
			{ securityOrigin: "http://localhost:43210" },
			{},
		];

		for (const req of untrustedRequests) {
			controller.selectSource("screen:0:0");
			const results: unknown[] = [];
			await controller.handleDisplayMediaRequest(req, (res: unknown) => results.push(res), { allowedOrigin });
			assert.deepEqual(results, [{}]);
		}
		assert.equal(getSourceCalls, 0);
	});

	it("registerIPC guards every display-capture channel with trustedAppWindows and trustedSender", async () => {
		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		const win = {};
		const mainFrame = { url: `${allowedOrigin}/chat/1` };
		const trustedEvent = { sender: { mainFrame }, senderFrame: mainFrame };
		const trustedAppWindows = new Set([win]);
		const BrowserWindow = { fromWebContents: (sender: unknown) => sender === trustedEvent.sender ? win : null };

		const controller = createDisplayCaptureController({
			desktopCapturer: { getSources: async () => createSources() },
			platform: "linux",
			env: { XDG_SESSION_TYPE: "x11" },
		});
		controller.registerIPC({
			ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn) },
			BrowserWindow,
			trustedAppWindows,
			origin: allowedOrigin,
		});

		const channels = Object.values(IPC_CHANNELS) as string[];
		assert.deepEqual([...handlers.keys()].sort(), [...channels].sort());

		// Trusted sender works on all four channels.
		assert.deepEqual(handlers.get(IPC_CHANNELS.capabilities)!(trustedEvent), {
			available: true,
			platform: "linux",
			useSystemPicker: false,
			canListSources: true,
		});
		const listed = await handlers.get(IPC_CHANNELS.listSources)!(trustedEvent) as Array<{ id: string }>;
		assert.equal(listed.length, 3);
		assert.equal((handlers.get(IPC_CHANNELS.selectSource)!(trustedEvent, "screen:0:0") as { ok: boolean }).ok, true);
		assert.deepEqual(handlers.get(IPC_CHANNELS.clearSource)!(trustedEvent), { ok: true });

		// Untrusted senders are rejected on every channel.
		const untrustedCases = [
			{ name: "subframe", event: { sender: trustedEvent.sender, senderFrame: { url: mainFrame.url } } },
			{ name: "unknown sender", event: { sender: { mainFrame }, senderFrame: mainFrame } },
			{ name: "foreign origin", event: (() => { const f = { url: "http://127.0.0.1:9999/" }; return { sender: Object.assign(trustedEvent.sender, {}), senderFrame: f }; })() },
		];
		for (const channel of channels) {
			for (const bad of untrustedCases) {
				assert.throws(() => handlers.get(channel)!(bad.event, "screen:0:0"), /Untrusted desktop request/, `${channel} (${bad.name})`);
			}
			// Navigated trusted window (origin changed).
			mainFrame.url = "https://untrusted.invalid/";
			assert.throws(() => handlers.get(channel)!(trustedEvent, "screen:0:0"), /Untrusted desktop request/, `${channel} (navigated)`);
			mainFrame.url = `${allowedOrigin}/chat/1`;

			// Unregistered window.
			trustedAppWindows.clear();
			assert.throws(() => handlers.get(channel)!(trustedEvent, "screen:0:0"), /Untrusted desktop request/, `${channel} (unregistered window)`);
			trustedAppWindows.add(win);
		}
	});
});

describe("electron/main.cjs and electron/preload.cjs display-capture wiring", () => {
	function bootMain({ platform, env = {}, argv = [] }: { platform: string; env?: Record<string, string>; argv?: string[] }) {
		const switches: Array<[string, string]> = [];
		const order: string[] = [];
		const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		let permReqHandler: ((wc: unknown, permission: string, cb: (allowed: boolean) => void, details: { requestingUrl?: string }) => void) | undefined;
		let permCheckHandler: ((wc: unknown, permission: string, origin: string) => boolean) | undefined;
		let displayHandler: ((req: unknown, cb: (grant: unknown) => void) => void) | undefined;
		let displayOptions: unknown;
		const windows: FakeWindow[] = [];

		class FakeWebContents extends EventEmitter {
			mainFrame = { url: "http://127.0.0.1:9000/" };
			setWindowOpenHandler() {}
			send() {}
			getZoomFactor() { return 1; }
		}
		class FakeWindow extends EventEmitter {
			webContents = new FakeWebContents();
			constructor() { super(); windows.push(this); }
			loadURL() {}
			show() {}
			isDestroyed() { return false; }
			static getAllWindows() { return windows; }
			static fromWebContents(sender: unknown) { return windows.find((w) => w.webContents === sender); }
		}

		const app = Object.assign(new EventEmitter(), {
			isPackaged: false,
			name: "LearnHarness",
			setName() {},
			getPath: () => "/fixture/LearnHarness",
			setPath() {},
			requestSingleInstanceLock: () => false,
			quit() {},
			exit() {},
			commandLine: {
				appendSwitch(key: string, value: string) {
					order.push(`switch:${key}=${value}`);
					switches.push([key, value]);
				},
			},
			whenReady: async () => { order.push("whenReady"); },
		});

		const electron = {
			app,
			BrowserWindow: FakeWindow,
			Menu: { buildFromTemplate: (v: unknown) => v, setApplicationMenu() {} },
			ipcMain: {
				on() {},
				handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handles.set(channel, fn),
			},
			nativeTheme: { themeSource: "system" },
			desktopCapturer: {
				getSources: async () => [{ id: "screen:0:0", name: "Display 1", display_id: "1", thumbnail: { toDataURL: () => "data:image/png;base64,OK" } }],
			},
			session: {
				defaultSession: {
					setPermissionRequestHandler(fn: typeof permReqHandler) { permReqHandler = fn; },
					setPermissionCheckHandler(fn: typeof permCheckHandler) { permCheckHandler = fn; },
					setDisplayMediaRequestHandler(fn: typeof displayHandler, opts: unknown) {
						displayHandler = fn;
						displayOptions = opts;
					},
				},
			},
			shell: { openExternal: async () => {} },
		};

		const context = createContext({
			require: (id: string) => {
				if (id === "electron") return electron;
				if (id === "node:fs") return { mkdirSync() {}, appendFileSync() {}, readFileSync: () => "{}" };
				if (id === "./dev-server-readiness.cjs") return { waitForDevServer: async () => {} };
				if (id === "./browser-service-readiness.cjs") return { waitForBrowserService: async () => {} };
				return mainRequire(id);
			},
			process: Object.assign(new EventEmitter(), {
				platform,
				argv,
				env: { LH_DEV_URL: "http://127.0.0.1:9000", ...env },
				connected: false,
				channel: undefined,
			}),
			__dirname: path.dirname(mainFile),
			URL,
			AbortController,
			console: { log() {}, error() {} },
		});

		runInContext(mainSource, context, { filename: mainFile });
		return {
			run: (code: string) => runInContext(code, context),
			switches,
			order,
			handles,
			windows,
			get permReqHandler() { return permReqHandler; },
			get permCheckHandler() { return permCheckHandler; },
			get displayHandler() { return displayHandler; },
			get displayOptions() { return displayOptions; },
		};
	}

	it("applies Linux PipeWire switch before app.whenReady(), registers display-capture permission and useSystemPicker handler", async () => {
		const f = bootMain({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-1" } });
		await f.run("main()");

		assert.deepEqual(f.switches, [["enable-features", "WebRTCPipeWireCapturer"]]);
		assert.deepEqual(f.order, ["switch:enable-features=WebRTCPipeWireCapturer", "whenReady"]);
		assert.deepEqual(JSON.parse(JSON.stringify(f.displayOptions)), { useSystemPicker: true });

		// Permission check & request handlers allow display-capture ONLY for owned origin.
		assert.equal(f.permCheckHandler!({}, "display-capture", "http://127.0.0.1:9000"), true);
		assert.equal(f.permCheckHandler!({}, "display-capture", "http://127.0.0.1:9001"), false);
		assert.equal(f.permCheckHandler!({}, "display-capture", "https://evil.example"), false);
		assert.equal(f.permCheckHandler!({}, "geolocation", "http://127.0.0.1:9000"), false);

		const reqResults: boolean[] = [];
		f.permReqHandler!({}, "display-capture", (ok) => reqResults.push(ok), { requestingUrl: "http://127.0.0.1:9000/chat/1" });
		f.permReqHandler!({}, "display-capture", (ok) => reqResults.push(ok), { requestingUrl: "https://evil.example/" });
		f.permReqHandler!({}, "display-capture", (ok) => reqResults.push(ok), { requestingUrl: "not-a-url" });
		assert.deepEqual(reqResults, [true, false, false]);

		// IPC capabilities report Wayland system picker support.
		const sender = f.windows[0]!.webContents;
		const trusted = { sender, senderFrame: sender.mainFrame };
		assert.deepEqual(f.handles.get(IPC_CHANNELS.capabilities)!(trusted), {
			available: true,
			platform: "linux",
			useSystemPicker: true,
			canListSources: true,
		});

		// Display media handler wired through main.cjs denies foreign origin and grants selected source for owned origin.
		f.handles.get(IPC_CHANNELS.selectSource)!(trusted, "screen:0:0");
		const foreignGrant: unknown[] = [];
		await f.displayHandler!({ securityOrigin: "https://evil.example" }, (grant) => foreignGrant.push(grant));
		assert.deepEqual(foreignGrant, [{}]);

		f.handles.get(IPC_CHANNELS.selectSource)!(trusted, "screen:0:0");
		const ownGrant: Array<{ video?: { id: string }; audio?: unknown }> = [];
		await f.displayHandler!({ frame: { url: "http://127.0.0.1:9000/chat/1" }, securityOrigin: "http://127.0.0.1:9000" }, (grant) => ownGrant.push(grant as { video?: { id: string }; audio?: unknown }));
		assert.equal(ownGrant[0]?.video?.id, "screen:0:0");
		assert.equal(ownGrant[0]?.audio, undefined);
	});

	it("does not append Linux PipeWire switch on macOS, Windows, or --browser-service", async () => {
		for (const platform of ["darwin", "win32"]) {
			const f = bootMain({ platform });
			await f.run("main()");
			assert.deepEqual(f.switches, [], platform);
		}
		const helper = bootMain({ platform: "linux", argv: ["electron", "--browser-service"] });
		assert.deepEqual(helper.switches, []);
	});

	it("preload exposes window.lh.displayCapture invoking the exact IPC channels", async () => {
		let bridge!: {
			displayCapture: {
				capabilities(): Promise<unknown>;
				listSources(): Promise<unknown>;
				selectSource(id: string): Promise<unknown>;
				clearSelectedSource(): Promise<unknown>;
			};
		};
		const invoked: unknown[][] = [];
		runInNewContext(preloadSource, {
			process: { platform: "linux", argv: [] },
			require: () => ({
				contextBridge: { exposeInMainWorld: (_name: string, api: typeof bridge) => { bridge = api; } },
				ipcRenderer: {
					on() {},
					invoke: async (...args: unknown[]) => { invoked.push(args); return { ok: true }; },
				},
			}),
		});

		await bridge.displayCapture.capabilities();
		await bridge.displayCapture.listSources();
		await bridge.displayCapture.selectSource("screen:0:0");
		await bridge.displayCapture.clearSelectedSource();
		assert.deepEqual(invoked, [
			[IPC_CHANNELS.capabilities],
			[IPC_CHANNELS.listSources],
			[IPC_CHANNELS.selectSource, "screen:0:0"],
			[IPC_CHANNELS.clearSource],
		]);
	});
});
