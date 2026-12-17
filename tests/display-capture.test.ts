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
	IPC_CHANNELS,
	normalizeOrigin,
	isDisplayCaptureAllowed,
	isDisplayCapturePermissionCheckAllowed,
	isDisplayCapturePermissionRequestAllowed,
	detectPickerStrategy,
	detectSystemPickerSupport,
	createDisplayCaptureController,
} = require("../electron/display-capture.cjs");

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);
const preloadSource = readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");

describe("display-capture origin normalization & loopback policy", () => {
	it("normalizes exact HTTP(S) origins including Electron 44 GURL::spec() trailing slashes", () => {
		assert.equal(normalizeOrigin("http://127.0.0.1:43210"), "http://127.0.0.1:43210");
		assert.equal(normalizeOrigin("http://127.0.0.1:43210/"), "http://127.0.0.1:43210");
		assert.equal(normalizeOrigin("http://localhost:3000/"), "http://localhost:3000");
		assert.equal(normalizeOrigin("http://[::1]:3000/"), "http://[::1]:3000");
		assert.equal(normalizeOrigin("https://127.0.0.1:8443/"), "https://127.0.0.1:8443");

		for (const invalid of [
			"",
			"null",
			"not-a-url",
			"file://",
			"file:///",
			"http://127.0.0.1:43210/chat",
			"http://127.0.0.1:43210//",
			"http://127.0.0.1:43210/.",
			"http://127.0.0.1:43210?",
			"http://127.0.0.1:43210?a=1",
			"http://127.0.0.1:43210#",
			"http://127.0.0.1:43210#frag",
			"http://user:pass@127.0.0.1:43210/",
			"http://@127.0.0.1:3000",
			"http://:@127.0.0.1:3000/",
			" http://127.0.0.1:43210",
			"http:\\\\127.0.0.1:43210",
			null,
			undefined,
			123,
		]) {
			assert.equal(normalizeOrigin(invalid), null, `expected null for ${String(invalid)}`);
		}
	});

	it("allows matching loopback origins (with or without trailing slash) and rejects foreign, non-loopback, or malformed origins", () => {
		for (const origin of ["http://127.0.0.1:41234", "http://localhost:3000", "http://[::1]:3000", "https://127.0.0.1:8443"]) {
			assert.equal(isDisplayCaptureAllowed(origin, origin), true, origin);
			assert.equal(isDisplayCaptureAllowed(`${origin}/`, origin), true, `${origin}/ vs ${origin}`);
			assert.equal(isDisplayCaptureAllowed(origin, `${origin}/`), true, `${origin} vs ${origin}/`);
		}
		const rejected: Array<[unknown, unknown]> = [
			["http://127.0.0.1:41235", "http://127.0.0.1:41234"],
			["http://localhost:41234", "http://127.0.0.1:41234"],
			["https://127.0.0.1:41234", "http://127.0.0.1:41234"],
			["http://127.0.0.1:41234/chat", "http://127.0.0.1:41234"],
			["https://example.com", "https://example.com"],
			["https://example.com/", "https://example.com"],
			["http://192.168.1.10:3000", "http://192.168.1.10:3000"],
			["file://", "file://"],
			["not-a-url", "not-a-url"],
			["", "http://127.0.0.1:41234"],
			["null", "http://127.0.0.1:41234"],
			[null, "http://127.0.0.1:41234"],
			[undefined, "http://127.0.0.1:41234"],
		];
		for (const [origin, allowed] of rejected) {
			assert.equal(isDisplayCaptureAllowed(origin, allowed), false, `${String(origin)} vs ${String(allowed)}`);
		}
	});
});

describe("display-capture picker strategy & system picker detection", () => {
	it("distinguishes macOS 15+ (Darwin >= 24), macOS < 15 (Darwin < 24), Linux Wayland, Linux X11, and Windows", () => {
		assert.equal(detectPickerStrategy({ platform: "darwin", env: {}, release: "24.0.0" }), "macos-system-picker");
		assert.equal(detectPickerStrategy({ platform: "darwin", env: {}, release: "25.1.0" }), "macos-system-picker");
		assert.equal(detectSystemPickerSupport({ platform: "darwin", env: {}, release: "24.2.0" }), true);

		assert.equal(detectPickerStrategy({ platform: "darwin", env: {}, release: "23.6.0" }), "in-app-picker");
		assert.equal(detectPickerStrategy({ platform: "darwin", env: {}, release: "22.1.0" }), "in-app-picker");
		assert.equal(detectPickerStrategy({ platform: "darwin", env: {}, release: "" }), "in-app-picker");
		assert.equal(detectSystemPickerSupport({ platform: "darwin", env: {}, release: "23.6.0" }), false);

		assert.equal(detectPickerStrategy({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-1" }, release: "6.12.0" }), "wayland-portal");
		assert.equal(detectPickerStrategy({ platform: "linux", env: { XDG_SESSION_TYPE: "wayland" }, release: "6.12.0" }), "wayland-portal");
		assert.equal(detectPickerStrategy({ platform: "linux", env: { XDG_SESSION_TYPE: "WAYLAND" }, release: "6.12.0" }), "wayland-portal");
		// Electron 44 useSystemPicker is macOS 15+ only; Wayland uses desktopCapturer portal flow.
		assert.equal(detectSystemPickerSupport({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-1" }, release: "6.12.0" }), false);

		assert.equal(detectPickerStrategy({ platform: "linux", env: { XDG_SESSION_TYPE: "x11" }, release: "6.12.0" }), "in-app-picker");
		assert.equal(detectPickerStrategy({ platform: "linux", env: { WAYLAND_DISPLAY: "   ", XDG_SESSION_TYPE: "x11" }, release: "6.12.0" }), "in-app-picker");
		assert.equal(detectPickerStrategy({ platform: "linux", env: {}, release: "6.12.0" }), "in-app-picker");

		assert.equal(detectPickerStrategy({ platform: "win32", env: {}, release: "10.0.22631" }), "in-app-picker");
		assert.equal(detectPickerStrategy({ platform: "win32", env: { WAYLAND_DISPLAY: "wayland-0" }, release: "10.0.22631" }), "in-app-picker");
		assert.equal(detectSystemPickerSupport({ platform: "win32", env: {}, release: "10.0.22631" }), false);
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

	function createTrustedWindow(id: number, url = `${allowedOrigin}/chat/abc`, origin = allowedOrigin) {
		const mainFrame: { url: string; origin: string; detached: boolean; top?: unknown } = {
			url,
			origin,
			detached: false,
		};
		mainFrame.top = mainFrame;
		const webContents = { id, mainFrame, isDestroyed: () => false };
		const win = { webContents, isDestroyed: () => false };
		return { win, webContents, mainFrame };
	}

	it("Wayland portal flow: reports canListSources=false, never triggers duplicate listSources, and grants via single 0x0 getSources without selectSource", async () => {
		const rawSources = [createSources()[0]!];
		const getSourcesCalls: unknown[] = [];
		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async (opts: unknown) => {
					getSourcesCalls.push(opts);
					return rawSources;
				},
			},
			platform: "linux",
			env: { WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "wayland" },
			release: "6.12.0",
		});

		assert.deepEqual(controller.capabilities(), {
			available: true,
			platform: "linux",
			useSystemPicker: true,
			pickerStrategy: "wayland-portal",
			canListSources: false,
		});
		assert.deepEqual(controller.handlerOptions, { useSystemPicker: false });

		// listSources() must return [] without calling desktopCapturer.getSources (avoids double portal prompt).
		assert.deepEqual(await controller.listSources(), []);
		assert.equal(getSourcesCalls.length, 0);

		const { win, mainFrame } = createTrustedWindow(1);
		const trustedAppWindows = new Set([win]);

		// Electron 44 GURL::spec() trailing slash securityOrigin works without prior selectSource().
		const granted: unknown[] = [];
		await controller.handleDisplayMediaRequest(
			{ frame: mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true, audioRequested: true },
			(res: unknown) => granted.push(res),
			{ allowedOrigin, trustedAppWindows },
		);
		assert.deepEqual(getSourcesCalls, [{ types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false }]);
		assert.equal(granted.length, 1);
		assert.deepEqual(Object.keys(granted[0] as object), ["video"]);
		assert.equal((granted[0] as { video: unknown }).video, rawSources[0]);

		// Empty portal result (user cancelled portal) -> callback(null).
		rawSources.length = 0;
		const cancelled: unknown[] = [];
		await controller.handleDisplayMediaRequest(
			{ frame: mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true, audioRequested: false },
			(res: unknown) => cancelled.push(res),
			{ allowedOrigin, trustedAppWindows },
		);
		assert.deepEqual(cancelled, [null]);
	});

	it("lists sanitized sources on in-app-picker platforms (X11/Windows/macOS < 15) and uses 0x0 thumbnailSize during request resolution", async () => {
		const rawSources = createSources();
		const requests: unknown[] = [];
		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async (opts: unknown) => {
					requests.push(opts);
					return rawSources;
				},
			},
			platform: "darwin",
			env: {},
			release: "23.6.0",
		});

		assert.deepEqual(controller.capabilities(), {
			available: true,
			platform: "darwin",
			useSystemPicker: false,
			pickerStrategy: "in-app-picker",
			canListSources: true,
		});
		assert.deepEqual(controller.handlerOptions, { useSystemPicker: false });

		const listed = await controller.listSources();
		assert.deepEqual(requests, [{ types: ["screen", "window"], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false }]);
		assert.deepEqual(listed, [
			{ id: "screen:0:0", name: "Entire Screen 1", kind: "screen", displayId: "69733248", thumbnailDataUrl: "data:image/png;base64,SCREEN0" },
			{ id: "window:101:0", name: "LibreOffice Calc — model.xlsx", kind: "window", displayId: "", thumbnailDataUrl: "data:image/png;base64,WIN101" },
			{ id: "window:102:0", name: "Window", kind: "window", displayId: "", thumbnailDataUrl: "" },
		]);
		assert.deepEqual(Object.keys(listed[0]!).sort(), ["displayId", "id", "kind", "name", "thumbnailDataUrl"]);

		const { win, mainFrame } = createTrustedWindow(7);
		const trustedAppWindows = new Set([win]);
		controller.selectSource("window:101:0", 7);

		const granted: unknown[] = [];
		await controller.handleDisplayMediaRequest(
			{ frame: mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true, audioRequested: false },
			(res: unknown) => granted.push(res),
			{ allowedOrigin, trustedAppWindows },
		);
		assert.deepEqual(requests[1], { types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
		assert.equal((granted[0] as { video: unknown }).video, rawSources[1]);
	});

	it("enforces callback(null) on every denial, single-shot callback even on errors, one-shot selection, TTL expiry, and cross-window isolation", async () => {
		let clock = 10_000;
		const rawSources = createSources();
		let getSourceCalls = 0;
		let throwOnGetSources = false;
		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async () => {
					getSourceCalls++;
					if (throwOnGetSources) throw new Error("capturer crashed");
					return rawSources;
				},
			},
			platform: "win32",
			env: {},
			release: "10.0.22631",
			now: () => clock,
			selectionTtlMs: 15_000,
		});

		const winA = createTrustedWindow(10);
		const winB = createTrustedWindow(20);
		const trustedAppWindows = new Set([winA.win, winB.win]);

		const reqA = { frame: winA.mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true, audioRequested: true };
		const reqB = { frame: winB.mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true, audioRequested: false };

		// No selection -> callback(null), never callback({}), no getSources call.
		const deniedEmpty: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqA, (res: unknown) => deniedEmpty.push(res), { allowedOrigin, trustedAppWindows });
		assert.deepEqual(deniedEmpty, [null]);
		assert.equal(getSourceCalls, 0);

		// Invalid source IDs / sender reject synchronously.
		for (const bad of ["", "   ", " screen:0:0", "screen:0:0\n", "a\0b", null, 123, "x".repeat(257)]) {
			assert.throws(() => controller.selectSource(bad, 10), /Invalid display capture source id/);
		}
		assert.throws(() => controller.selectSource("screen:0:0", null), /Invalid display capture sender/);

		// Cross-window isolation: Win A selects source -> Win B cannot steal it -> Win A still succeeds.
		const selected = controller.selectSource("window:101:0", 10);
		assert.deepEqual(selected, { ok: true, sourceId: "window:101:0", expiresAt: 25_000 });

		const deniedB: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqB, (res: unknown) => deniedB.push(res), { allowedOrigin, trustedAppWindows });
		assert.deepEqual(deniedB, [null]);
		assert.equal(getSourceCalls, 0);

		const grantedA: Array<Record<string, unknown>> = [];
		await controller.handleDisplayMediaRequest(reqA, (res: Record<string, unknown>) => grantedA.push(res), { allowedOrigin, trustedAppWindows });
		assert.equal(grantedA.length, 1);
		assert.deepEqual(Object.keys(grantedA[0]!), ["video"]);
		assert.equal(grantedA[0]!.video, rawSources[1]);
		assert.equal(Object.hasOwn(grantedA[0]!, "audio"), false);
		assert.equal(getSourceCalls, 1);

		// One-shot: replay for Win A is denied with null.
		const replay: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqA, (res: unknown) => replay.push(res), { allowedOrigin, trustedAppWindows });
		assert.deepEqual(replay, [null]);
		assert.equal(getSourceCalls, 1);

		// TTL expiration denies with null.
		controller.selectSource("screen:0:0", 10);
		clock = 25_001;
		const expired: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqA, (res: unknown) => expired.push(res), { allowedOrigin, trustedAppWindows });
		assert.deepEqual(expired, [null]);
		assert.equal(getSourceCalls, 1);

		// clearSelectedSource(senderId) revokes only that window's selection.
		controller.selectSource("screen:0:0", 10);
		controller.selectSource("screen:0:0", 20);
		assert.deepEqual(controller.clearSelectedSource(10), { ok: true });
		const clearedA: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqA, (res: unknown) => clearedA.push(res), { allowedOrigin, trustedAppWindows });
		assert.deepEqual(clearedA, [null]);
		const stillValidB: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqB, (res: unknown) => stillValidB.push(res), { allowedOrigin, trustedAppWindows });
		assert.equal((stillValidB[0] as { video: { id: string } }).video.id, "screen:0:0");

		// Source no longer present -> callback(null).
		controller.selectSource("window:999:0", 10);
		const missing: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqA, (res: unknown) => missing.push(res), { allowedOrigin, trustedAppWindows });
		assert.deepEqual(missing, [null]);

		// getSources throws -> callback(null) invoked strictly once.
		controller.selectSource("screen:0:0", 10);
		throwOnGetSources = true;
		const errored: unknown[] = [];
		await controller.handleDisplayMediaRequest(reqA, (res: unknown) => errored.push(res), { allowedOrigin, trustedAppWindows });
		assert.deepEqual(errored, [null]);
		throwOnGetSources = false;

		// Callback throwing on grant MUST NOT double-invoke callback with null!
		controller.selectSource("screen:0:0", 10);
		let cbCalls = 0;
		await assert.rejects(
			() => controller.handleDisplayMediaRequest(
				reqA,
				() => {
					cbCalls++;
					throw new Error("frame destroyed during callback");
				},
				{ allowedOrigin, trustedAppWindows },
			),
			/frame destroyed during callback/,
		);
		assert.equal(cbCalls, 1);
	});

	it("handleDisplayMediaRequest fails closed on subframes, detached frames, empty securityOrigin, !videoRequested, and untrusted windows", async () => {
		let getSourceCalls = 0;
		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async () => {
					getSourceCalls++;
					return createSources();
				},
			},
			platform: "win32",
			release: "10.0.22631",
		});

		const trusted = createTrustedWindow(1);
		const untrusted = createTrustedWindow(2);
		const trustedAppWindows = new Set([trusted.win]);

		const subFrame = { url: `${allowedOrigin}/embed`, origin: allowedOrigin, detached: false, top: trusted.mainFrame };
		const nullTopFrame = { url: `${allowedOrigin}/`, origin: allowedOrigin, detached: false, top: null };
		const undefinedTopFrame = { url: `${allowedOrigin}/`, origin: allowedOrigin, detached: false };
		const detachedFrame: { url: string; origin: string; detached: boolean; top?: unknown } = {
			url: `${allowedOrigin}/`,
			origin: allowedOrigin,
			detached: true,
		};
		detachedFrame.top = detachedFrame;
		const opaqueOriginFrame: { url: string; origin: string; detached: boolean; top?: unknown } = {
			url: `${allowedOrigin}/`,
			origin: "null",
			detached: false,
		};
		opaqueOriginFrame.top = opaqueOriginFrame;

		const rejectedRequests = [
			{ name: "videoRequested=false", req: { frame: trusted.mainFrame, securityOrigin: allowedOrigin, videoRequested: false } },
			{ name: "videoRequested missing", req: { frame: trusted.mainFrame, securityOrigin: allowedOrigin } },
			{ name: "missing frame", req: { frame: null, securityOrigin: allowedOrigin, videoRequested: true } },
			{ name: "frame.top === null", req: { frame: nullTopFrame, securityOrigin: allowedOrigin, videoRequested: true } },
			{ name: "frame.top === undefined", req: { frame: undefinedTopFrame, securityOrigin: allowedOrigin, videoRequested: true } },
			{ name: "subframe", req: { frame: subFrame, securityOrigin: allowedOrigin, videoRequested: true } },
			{ name: "detached frame", req: { frame: detachedFrame, securityOrigin: allowedOrigin, videoRequested: true } },
			{ name: "empty securityOrigin (sandboxed)", req: { frame: trusted.mainFrame, securityOrigin: "", videoRequested: true } },
			{ name: "opaque frame.origin", req: { frame: opaqueOriginFrame, securityOrigin: allowedOrigin, videoRequested: true } },
			{ name: "foreign securityOrigin", req: { frame: trusted.mainFrame, securityOrigin: "https://evil.example", videoRequested: true } },
			{ name: "untrusted window", req: { frame: untrusted.mainFrame, securityOrigin: allowedOrigin, videoRequested: true } },
			{ name: "empty request", req: {} },
		];

		for (const { name, req } of rejectedRequests) {
			controller.selectSource("screen:0:0", 1);
			const results: unknown[] = [];
			await controller.handleDisplayMediaRequest(req, (res: unknown) => results.push(res), { allowedOrigin, trustedAppWindows });
			assert.deepEqual(results, [null], `expected callback(null) for ${name}`);
		}
		assert.equal(getSourceCalls, 0);
	});

	it("handleDisplayMediaRequest denies with callback(null) if window is destroyed or navigates away while getSources is pending", async () => {
		// 1) Wayland portal path: window destroyed while portal getSources is pending.
		{
			let resolvePortal!: (sources: unknown[]) => void;
			const controller = createDisplayCaptureController({
				desktopCapturer: {
					getSources: () => new Promise((resolve) => { resolvePortal = resolve; }),
				},
				platform: "linux",
				env: { WAYLAND_DISPLAY: "wayland-1" },
				release: "6.12.0",
			});
			const { win, mainFrame } = createTrustedWindow(11);
			let destroyed = false;
			win.isDestroyed = () => destroyed;
			const trustedAppWindows = new Set([win]);
			const results: unknown[] = [];

			const pending = controller.handleDisplayMediaRequest(
				{ frame: mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true },
				(res: unknown) => results.push(res),
				{ allowedOrigin, trustedAppWindows },
			);
			destroyed = true;
			resolvePortal(createSources());
			await pending;
			assert.deepEqual(results, [null]);
		}

		// 2) Wayland portal path: window navigates to a foreign origin while portal getSources is pending.
		{
			let resolvePortal!: (sources: unknown[]) => void;
			const controller = createDisplayCaptureController({
				desktopCapturer: {
					getSources: () => new Promise((resolve) => { resolvePortal = resolve; }),
				},
				platform: "linux",
				env: { WAYLAND_DISPLAY: "wayland-1" },
				release: "6.12.0",
			});
			const { win, mainFrame } = createTrustedWindow(12);
			const trustedAppWindows = new Set([win]);
			const results: unknown[] = [];

			const pending = controller.handleDisplayMediaRequest(
				{ frame: mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true },
				(res: unknown) => results.push(res),
				{ allowedOrigin, trustedAppWindows },
			);
			mainFrame.url = "https://evil.example/phish";
			mainFrame.origin = "https://evil.example";
			resolvePortal(createSources());
			await pending;
			assert.deepEqual(results, [null]);
		}

		// 3) In-app-picker path: window navigates away (or closes) while getSources is pending.
		{
			let resolveSources!: (sources: unknown[]) => void;
			const controller = createDisplayCaptureController({
				desktopCapturer: {
					getSources: () => new Promise((resolve) => { resolveSources = resolve; }),
				},
				platform: "win32",
				env: {},
				release: "10.0.22631",
			});
			const { win, mainFrame } = createTrustedWindow(13);
			const trustedAppWindows = new Set([win]);
			controller.selectSource("screen:0:0", 13);
			const results: unknown[] = [];

			const pending = controller.handleDisplayMediaRequest(
				{ frame: mainFrame, securityOrigin: `${allowedOrigin}/`, videoRequested: true },
				(res: unknown) => results.push(res),
				{ allowedOrigin, trustedAppWindows },
			);
			mainFrame.detached = true;
			resolveSources(createSources());
			await pending;
			assert.deepEqual(results, [null]);
		}
	});

	it("permission helpers reject subframes, opaque securityOrigin, untrusted windows, and non-loopback origins", () => {
		const trusted = createTrustedWindow(1);
		const untrusted = createTrustedWindow(2);
		const trustedAppWindows = new Set([trusted.win]);
		const BrowserWindow = {
			fromWebContents: (wc: unknown) => wc === trusted.webContents ? trusted.win : wc === untrusted.webContents ? untrusted.win : null,
		};

		// Valid trusted main frame with trailing-slash origin passes both check and request.
		assert.equal(
			isDisplayCapturePermissionCheckAllowed({
				wc: trusted.webContents,
				origin: `${allowedOrigin}/`,
				details: { isMainFrame: true, requestingUrl: `${allowedOrigin}/chat/1`, securityOrigin: `${allowedOrigin}/` },
				allowedOrigin,
				BrowserWindow,
				trustedAppWindows,
			}),
			true,
		);
		assert.equal(
			isDisplayCapturePermissionRequestAllowed({
				wc: trusted.webContents,
				details: { isMainFrame: true, requestingUrl: `${allowedOrigin}/chat/1`, securityOrigin: `${allowedOrigin}/` },
				allowedOrigin,
				BrowserWindow,
				trustedAppWindows,
			}),
			true,
		);

		// Subframe, empty securityOrigin, untrusted window, non-loopback origin all fail closed.
		assert.equal(
			isDisplayCapturePermissionRequestAllowed({
				wc: trusted.webContents,
				details: { isMainFrame: false, requestingUrl: `${allowedOrigin}/embed`, securityOrigin: allowedOrigin },
				allowedOrigin,
				BrowserWindow,
				trustedAppWindows,
			}),
			false,
		);
		assert.equal(
			isDisplayCapturePermissionRequestAllowed({
				wc: trusted.webContents,
				details: { isMainFrame: true, requestingUrl: `${allowedOrigin}/chat/1`, securityOrigin: "" },
				allowedOrigin,
				BrowserWindow,
				trustedAppWindows,
			}),
			false,
		);
		assert.equal(
			isDisplayCapturePermissionRequestAllowed({
				wc: untrusted.webContents,
				details: { isMainFrame: true, requestingUrl: `${allowedOrigin}/chat/1`, securityOrigin: allowedOrigin },
				allowedOrigin,
				BrowserWindow,
				trustedAppWindows,
			}),
			false,
		);
		assert.equal(
			isDisplayCapturePermissionCheckAllowed({
				wc: trusted.webContents,
				origin: `${allowedOrigin}/`,
				details: { isMainFrame: false, requestingUrl: `${allowedOrigin}/embed` },
				allowedOrigin,
				BrowserWindow,
				trustedAppWindows,
			}),
			false,
		);
		assert.equal(
			isDisplayCapturePermissionCheckAllowed({
				wc: trusted.webContents,
				origin: "https://example.com/",
				details: { isMainFrame: true, requestingUrl: "https://example.com/" },
				allowedOrigin: "https://example.com",
				BrowserWindow,
				trustedAppWindows,
			}),
			false,
		);
	});

	it("registerIPC guards every display-capture channel with trustedAppWindows and trustedSender", async () => {
		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		const { win, webContents, mainFrame } = createTrustedWindow(42);
		const trustedEvent = { sender: webContents, senderFrame: mainFrame };
		const trustedAppWindows = new Set([win]);
		const BrowserWindow = { fromWebContents: (sender: unknown) => sender === webContents ? win : null };

		const controller = createDisplayCaptureController({
			desktopCapturer: { getSources: async () => createSources() },
			platform: "linux",
			env: { XDG_SESSION_TYPE: "x11" },
			release: "6.12.0",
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
			pickerStrategy: "in-app-picker",
			canListSources: true,
		});
		const listed = await handlers.get(IPC_CHANNELS.listSources)!(trustedEvent) as Array<{ id: string }>;
		assert.equal(listed.length, 3);
		assert.equal((handlers.get(IPC_CHANNELS.selectSource)!(trustedEvent, "screen:0:0") as { ok: boolean }).ok, true);
		assert.deepEqual(handlers.get(IPC_CHANNELS.clearSource)!(trustedEvent), { ok: true });

		// Untrusted senders are rejected on every channel.
		const untrustedCases = [
			{ name: "subframe", event: { sender: webContents, senderFrame: { url: mainFrame.url } } },
			{ name: "unknown sender", event: { sender: { id: 99, mainFrame }, senderFrame: mainFrame } },
			{ name: "foreign origin", event: { sender: webContents, senderFrame: { url: "http://127.0.0.1:9999/" } } },
		];
		for (const channel of channels) {
			for (const bad of untrustedCases) {
				assert.throws(() => handlers.get(channel)!(bad.event, "screen:0:0"), /Untrusted desktop request/, `${channel} (${bad.name})`);
			}
			// Navigated trusted window (origin changed).
			mainFrame.url = "https://untrusted.invalid/";
			assert.throws(() => handlers.get(channel)!(trustedEvent, "screen:0:0"), /Untrusted desktop request/, `${channel} (navigated)`);
			mainFrame.url = `${allowedOrigin}/chat/abc`;

			// Unregistered window.
			trustedAppWindows.clear();
			assert.throws(() => handlers.get(channel)!(trustedEvent, "screen:0:0"), /Untrusted desktop request/, `${channel} (unregistered window)`);
			trustedAppWindows.add(win);
		}
	});

	it("registerIPC rejects non-loopback origin (e.g. LAN LH_DEV_URL) on list-sources, select-source, and all channels", () => {
		const nonLoopbackOrigin = "http://192.168.1.10:3000";
		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		let getSourcesCalled = 0;
		const { win, webContents, mainFrame } = createTrustedWindow(43, `${nonLoopbackOrigin}/chat/1`, nonLoopbackOrigin);
		const event = { sender: webContents, senderFrame: mainFrame };
		const trustedAppWindows = new Set([win]);
		const BrowserWindow = { fromWebContents: (sender: unknown) => sender === webContents ? win : null };

		const controller = createDisplayCaptureController({
			desktopCapturer: {
				getSources: async () => {
					getSourcesCalled++;
					return createSources();
				},
			},
			platform: "linux",
			env: { XDG_SESSION_TYPE: "x11" },
			release: "6.12.0",
		});
		controller.registerIPC({
			ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn) },
			BrowserWindow,
			trustedAppWindows,
			origin: nonLoopbackOrigin,
		});

		for (const channel of Object.values(IPC_CHANNELS) as string[]) {
			assert.throws(
				() => handlers.get(channel)!(event, "screen:0:0"),
				/Untrusted desktop request/,
				`non-loopback ${channel} must fail closed`,
			);
		}
		assert.equal(getSourcesCalled, 0);
	});
});

describe("electron/main.cjs and electron/preload.cjs display-capture wiring", () => {
	function bootMain({
		platform,
		env = {},
		argv = [],
		release = "6.12.0",
	}: {
		platform: string;
		env?: Record<string, string>;
		argv?: string[];
		release?: string;
	}) {
		const switches: Array<[string, string]> = [];
		const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		const getSourcesCalls: unknown[] = [];
		const logs: string[] = [];
		let permReqHandler: ((wc: unknown, permission: string, cb: (allowed: boolean) => void, details: Record<string, unknown>) => void) | undefined;
		let permCheckHandler: ((wc: unknown, permission: string, origin: string, details?: Record<string, unknown>) => boolean) | undefined;
		let displayHandler: ((req: unknown, cb: (grant: unknown) => void) => unknown) | undefined;
		let displayOptions: unknown;
		const windows: FakeWindow[] = [];
		let nextWcId = 1;
		const devUrl = env.LH_DEV_URL ?? "http://127.0.0.1:9000";
		const devOrigin = new URL(devUrl).origin;

		class FakeWebContents extends EventEmitter {
			id = nextWcId++;
			mainFrame: { url: string; origin: string; detached: boolean; top?: unknown };
			constructor() {
				super();
				this.mainFrame = { url: `${devOrigin}/`, origin: devOrigin, detached: false };
				this.mainFrame.top = this.mainFrame;
			}
			setWindowOpenHandler() {}
			send() {}
			getZoomFactor() { return 1; }
			isDestroyed() { return false; }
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
					switches.push([key, value]);
				},
			},
			whenReady: async () => {},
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
				getSources: async (opts: unknown) => {
					getSourcesCalls.push(opts);
					return [{ id: "screen:0:0", name: "Display 1", display_id: "1", thumbnail: { toDataURL: () => "data:image/png;base64,OK" } }];
				},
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
				if (id === "node:os") return { release: () => release };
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
			console: { log(msg: unknown) { logs.push(String(msg)); }, error() {} },
		});

		runInContext(mainSource, context, { filename: mainFile });
		return {
			run: (code: string) => runInContext(code, context),
			switches,
			handles,
			windows,
			getSourcesCalls,
			logs,
			get permReqHandler() { return permReqHandler; },
			get permCheckHandler() { return permCheckHandler; },
			get displayHandler() { return displayHandler; },
			get displayOptions() { return displayOptions; },
		};
	}

	it("wires Linux Wayland portal flow without clobbering --enable-features, normalizes trailing-slash origins, and enforces permission guards", async () => {
		const f = bootMain({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-1" }, release: "6.12.0" });
		await f.run("main()");

		// Chromium 152 (Electron 44) enables PipeWire natively: never clobber --enable-features!
		assert.deepEqual(f.switches, []);
		assert.deepEqual(JSON.parse(JSON.stringify(f.displayOptions)), { useSystemPicker: false });

		const sender = f.windows[0]!.webContents;
		const trusted = { sender, senderFrame: sender.mainFrame };
		const untrustedWc = { id: 999, mainFrame: { url: "http://127.0.0.1:9000/", origin: "http://127.0.0.1:9000" } };

		// Permission check handles Electron 44 GURL::spec() trailing slash & rejects subframes/untrusted windows.
		assert.equal(f.permCheckHandler!(sender, "display-capture", "http://127.0.0.1:9000/", { isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1" }), true);
		assert.equal(f.permCheckHandler!(sender, "display-capture", "http://127.0.0.1:9000/", { isMainFrame: false, requestingUrl: "http://127.0.0.1:9000/embed" }), false);
		assert.equal(f.permCheckHandler!(untrustedWc, "display-capture", "http://127.0.0.1:9000/", { isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/" }), false);
		assert.equal(f.permCheckHandler!(sender, "display-capture", "http://127.0.0.1:9001/", { isMainFrame: true }), false);
		assert.equal(f.permCheckHandler!(sender, "display-capture", "https://evil.example/", { isMainFrame: true }), false);
		assert.equal(f.permCheckHandler!(sender, "geolocation", "http://127.0.0.1:9000/", { isMainFrame: true }), false);
		// Trailing slash also works for clipboard/media/local-fonts checks; mic dictation (audio / undefined) stays allowed while video is gated.
		assert.equal(f.permCheckHandler!(sender, "clipboard-sanitized-write", "http://127.0.0.1:9000/"), true);
		assert.equal(f.permCheckHandler!(sender, "media", "http://127.0.0.1:9000/", { mediaType: "audio" }), true);
		assert.equal(f.permCheckHandler!(sender, "media", "http://127.0.0.1:9000/"), true);
		assert.equal(f.permCheckHandler!(sender, "media", "http://127.0.0.1:9000/", { mediaType: "video", isMainFrame: false, requestingUrl: "http://127.0.0.1:9000/embed" }), false);
		assert.equal(f.permCheckHandler!(sender, "media", "http://127.0.0.1:9000/", { mediaType: "video", isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1" }), true);

		const reqResults: boolean[] = [];
		f.permReqHandler!(sender, "display-capture", (ok) => reqResults.push(ok), { isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1", securityOrigin: "http://127.0.0.1:9000/" });
		f.permReqHandler!(sender, "display-capture", (ok) => reqResults.push(ok), { isMainFrame: false, requestingUrl: "http://127.0.0.1:9000/embed", securityOrigin: "http://127.0.0.1:9000/" });
		f.permReqHandler!(sender, "display-capture", (ok) => reqResults.push(ok), { isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1", securityOrigin: "" });
		f.permReqHandler!(untrustedWc, "display-capture", (ok) => reqResults.push(ok), { isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1", securityOrigin: "http://127.0.0.1:9000/" });
		f.permReqHandler!(sender, "display-capture", (ok) => reqResults.push(ok), { isMainFrame: true, requestingUrl: "https://evil.example/" });
		f.permReqHandler!(sender, "display-capture", (ok) => reqResults.push(ok), { isMainFrame: true, requestingUrl: "not-a-url" });
		assert.deepEqual(reqResults, [true, false, false, false, false, false]);

		// Electron 44 getDisplayMedia() sends permission="media" with mediaTypes=[]: strictly guarded by display-capture policy,
		// while audio-only mic dictation (mediaTypes=["audio"]) continues working normally via fromOwnOrigin.
		const mediaReqResults: boolean[] = [];
		f.permReqHandler!(sender, "media", (ok) => mediaReqResults.push(ok), { mediaTypes: [], isMainFrame: false, requestingUrl: "http://127.0.0.1:9000/embed", securityOrigin: "http://127.0.0.1:9000/" });
		f.permReqHandler!(untrustedWc, "media", (ok) => mediaReqResults.push(ok), { mediaTypes: [], isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1", securityOrigin: "http://127.0.0.1:9000/" });
		f.permReqHandler!(sender, "media", (ok) => mediaReqResults.push(ok), { mediaTypes: [], isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1", securityOrigin: "" });
		f.permReqHandler!(sender, "media", (ok) => mediaReqResults.push(ok), { mediaTypes: [], isMainFrame: true, requestingUrl: "http://127.0.0.1:9000/chat/1", securityOrigin: "http://127.0.0.1:9000/" });
		f.permReqHandler!(sender, "media", (ok) => mediaReqResults.push(ok), { mediaTypes: ["audio"], isMainFrame: false, requestingUrl: "http://127.0.0.1:9000/chat/1" });
		f.permReqHandler!(sender, "media", (ok) => mediaReqResults.push(ok), { mediaTypes: ["audio", "video"], isMainFrame: false, requestingUrl: "http://127.0.0.1:9000/embed", securityOrigin: "http://127.0.0.1:9000/" });
		assert.deepEqual(mediaReqResults, [false, false, false, true, true, false]);

		// Non-loopback LH_DEV_URL cannot bypass display-capture via mediaTypes=[] either.
		const lan = bootMain({ platform: "darwin", env: { LH_DEV_URL: "http://192.168.1.10:9000" }, release: "24.2.0" });
		await lan.run("main()");
		const lanSender = lan.windows[0]!.webContents;
		const lanMediaResults: boolean[] = [];
		lan.permReqHandler!(lanSender, "media", (ok) => lanMediaResults.push(ok), {
			mediaTypes: [],
			isMainFrame: true,
			requestingUrl: "http://192.168.1.10:9000/chat/1",
			securityOrigin: "http://192.168.1.10:9000/",
		});
		assert.deepEqual(lanMediaResults, [false]);

		// Capabilities report Wayland portal strategy with canListSources=false.
		assert.deepEqual(f.handles.get(IPC_CHANNELS.capabilities)!(trusted), {
			available: true,
			platform: "linux",
			useSystemPicker: true,
			pickerStrategy: "wayland-portal",
			canListSources: false,
		});

		// Wayland listSources returns [] without triggering getSources.
		assert.deepEqual(await f.handles.get(IPC_CHANNELS.listSources)!(trusted), []);
		assert.equal(f.getSourcesCalls.length, 0);

		// Foreign origin denied with callback(null).
		const foreignGrant: unknown[] = [];
		await f.displayHandler!({ frame: sender.mainFrame, securityOrigin: "https://evil.example/", videoRequested: true }, (grant) => foreignGrant.push(grant));
		assert.deepEqual(foreignGrant, [null]);

		// Owned origin on Wayland grants via single 0x0 portal getSources without selectSource().
		const ownGrant: Array<{ video?: { id: string }; audio?: unknown }> = [];
		await f.displayHandler!(
			{ frame: sender.mainFrame, securityOrigin: "http://127.0.0.1:9000/", videoRequested: true, audioRequested: true },
			(grant) => ownGrant.push(grant as { video?: { id: string }; audio?: unknown }),
		);
		assert.equal(ownGrant[0]?.video?.id, "screen:0:0");
		assert.equal(ownGrant[0]?.audio, undefined);
		assert.deepEqual(f.getSourcesCalls, [{ types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false }]);

		// Async rejection from Electron's callback is caught and logged without an unhandledRejection.
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			await f.displayHandler!(
				{ frame: sender.mainFrame, securityOrigin: "http://127.0.0.1:9000/", videoRequested: true },
				() => {
					throw new Error("electron callback exploded");
				},
			);
			await new Promise((r) => setImmediate(r));
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
		assert.deepEqual(unhandled, []);
		assert.ok(f.logs.some((line) => line.includes("display-capture: handler error: electron callback exploded")));
	});

	it("enables useSystemPicker only on macOS 15+ (Darwin >= 24), clears pendingSelection on did-navigate/closed, and skips controller creation in --browser-service", async () => {
		const mac15 = bootMain({ platform: "darwin", release: "24.2.0" });
		await mac15.run("main()");
		assert.deepEqual(JSON.parse(JSON.stringify(mac15.displayOptions)), { useSystemPicker: true });
		assert.equal(mac15.switches.length, 0);

		const mac14 = bootMain({ platform: "darwin", release: "23.6.0" });
		await mac14.run("main()");
		assert.deepEqual(JSON.parse(JSON.stringify(mac14.displayOptions)), { useSystemPicker: false });
		assert.equal(mac14.switches.length, 0);

		// Verify did-navigate and closed clear pending selection on in-app-picker platforms.
		const win = mac14.windows[0]!;
		const sender = win.webContents;
		const trusted = { sender, senderFrame: sender.mainFrame };
		mac14.handles.get(IPC_CHANNELS.selectSource)!(trusted, "screen:0:0");
		sender.emit("did-navigate");
		const afterNav: unknown[] = [];
		await mac14.displayHandler!(
			{ frame: sender.mainFrame, securityOrigin: "http://127.0.0.1:9000/", videoRequested: true },
			(grant) => afterNav.push(grant),
		);
		assert.deepEqual(afterNav, [null]);

		mac14.handles.get(IPC_CHANNELS.selectSource)!(trusted, "screen:0:0");
		win.emit("closed");
		const afterClose: unknown[] = [];
		await mac14.displayHandler!(
			{ frame: sender.mainFrame, securityOrigin: "http://127.0.0.1:9000/", videoRequested: true },
			(grant) => afterClose.push(grant),
		);
		assert.deepEqual(afterClose, [null]);

		// --browser-service never instantiates displayCapture or registers display-capture IPC.
		const helper = bootMain({ platform: "linux", argv: ["electron", "--browser-service"] });
		assert.equal(helper.run("displayCapture"), null);
		assert.equal(helper.handles.size, 0);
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
