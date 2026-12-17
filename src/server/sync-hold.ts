/**
 * Server-side sync hold, post-pull reload, and desktop secret/lifecycle IPC bridge.
 *
 * Wraps the pure core registry (`src/core/sync-hold.ts`) with filesystem schema
 * checks, store/runtime cache reload, SSE broadcast (`sync-reloaded`), and
 * private Node child IPC to Electron main's safeStorage-backed secret store.
 */

import { randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import {
	acquireSyncHold,
	assertNotSyncHeld,
	beginWork,
	DEFAULT_SYNC_IDLE_DEBOUNCE_MS,
	forceReleaseSyncHold,
	getActiveSyncWork,
	getSyncHold,
	getSyncHoldStatus,
	isSyncHeld,
	isSyncHoldError,
	onSyncHoldReleased,
	onSyncIdle,
	releaseSyncHold,
	resetSyncHoldForTest,
	SyncHoldError,
	type AcquireSyncHoldOptions,
	type AcquireSyncHoldResult,
	type ActiveSyncWork,
	type OnSyncIdleOptions,
	type PublicSyncHoldInfo,
	type SyncHoldInfo,
	type SyncHoldStatus,
	type SyncWorkKind,
} from "../core/sync-hold.ts";
import type { DataFormatCompatibilityResult } from "../core/data-format.ts";
import type { PluginHostServices, PluginReloadResult, PluginSyncHoldResult } from "../core/plugins.ts";
import { checkDataFormatCompatibility, writeDataFormatIfCompatible } from "../store/data-format.ts";
import { refreshWorkerRequestAdmission } from "../agent/worker-request-admission.ts";
import { syncCustomProvider } from "./custom-provider.ts";

export {
	acquireSyncHold,
	assertNotSyncHeld,
	beginWork,
	DEFAULT_SYNC_IDLE_DEBOUNCE_MS,
	forceReleaseSyncHold,
	getActiveSyncWork,
	getSyncHold,
	getSyncHoldStatus,
	isSyncHeld,
	isSyncHoldError,
	onSyncHoldReleased,
	onSyncIdle,
	releaseSyncHold,
	resetSyncHoldForTest,
	SyncHoldError,
	checkDataFormatCompatibility,
	writeDataFormatIfCompatible,
	type AcquireSyncHoldOptions,
	type AcquireSyncHoldResult,
	type ActiveSyncWork,
	type OnSyncIdleOptions,
	type PublicSyncHoldInfo,
	type SyncHoldInfo,
	type SyncHoldStatus,
	type SyncWorkKind,
};

export const SYNC_SECRETS_IPC_CHANNEL = "lh:sync:secrets";
export const SYNC_LIFECYCLE_IPC_CHANNEL = "lh:sync:lifecycle";

export interface SyncSecretAdapter {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	has(key: string): Promise<boolean>;
	delete(key: string): Promise<boolean>;
}

interface PendingIpcRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface SyncBridgeGlobal {
	__lhSyncSecretAdapterOverride?: SyncSecretAdapter | null;
	__lhSyncIpcPending?: Map<string, PendingIpcRequest>;
	__lhSyncIpcListenerAttached?: boolean;
}

function bridgeGlobal(): SyncBridgeGlobal {
	return globalThis as typeof globalThis & SyncBridgeGlobal;
}

function desktopIpcAvailable(): boolean {
	return (
		process.env.LH_DESKTOP_SERVER === "1" &&
		(process.env.LH_DESKTOP_API_SECRET?.length ?? 0) >= 64 &&
		typeof process.send === "function" &&
		process.connected === true
	);
}

function pendingIpc(): Map<string, PendingIpcRequest> {
	const g = bridgeGlobal();
	return (g.__lhSyncIpcPending ??= new Map());
}

function ensureIpcListener(): void {
	const g = bridgeGlobal();
	if (g.__lhSyncIpcListenerAttached) return;
	g.__lhSyncIpcListenerAttached = true;
	process.on("message", (message: unknown) => {
		if (!message || typeof message !== "object") return;
		const packet = message as Record<string, unknown>;
		if (packet.channel !== SYNC_SECRETS_IPC_CHANNEL || typeof packet.id !== "string") return;
		const entry = pendingIpc().get(packet.id);
		if (!entry) return;
		pendingIpc().delete(packet.id);
		clearTimeout(entry.timer);
		if (packet.ok === true) {
			entry.resolve(packet.value);
		} else {
			entry.reject(new Error(typeof packet.error === "string" ? packet.error : "Desktop sync secret operation failed."));
		}
	});
}

function sendDesktopSecretIpc<T>(op: "get" | "set" | "has" | "delete", key: string, value?: string): Promise<T> {
	if (!desktopIpcAvailable()) {
		return Promise.reject(new Error("Desktop encrypted secret storage is unavailable outside the LearnHarness desktop app."));
	}
	ensureIpcListener();
	const id = randomUUID();
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			pendingIpc().delete(id);
			reject(new Error(`Desktop sync secret IPC timed out (${op}).`));
		}, 10_000);
		timer.unref?.();
		pendingIpc().set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
		process.send!(
			{ channel: SYNC_SECRETS_IPC_CHANNEL, id, op, key, ...(value !== undefined ? { value } : {}) },
			(error) => {
				if (!error) return;
				const entry = pendingIpc().get(id);
				if (!entry) return;
				pendingIpc().delete(id);
				clearTimeout(entry.timer);
				reject(error);
			},
		);
	});
}

const defaultDesktopSecretAdapter: SyncSecretAdapter = {
	async get(key) {
		const value = await sendDesktopSecretIpc<string | null>("get", key);
		return typeof value === "string" ? value : null;
	},
	async set(key, value) {
		await sendDesktopSecretIpc<void>("set", key, value);
	},
	async has(key) {
		return Boolean(await sendDesktopSecretIpc<boolean>("has", key));
	},
	async delete(key) {
		return Boolean(await sendDesktopSecretIpc<boolean>("delete", key));
	},
};

/** Test/runtime injection seam for sync secret storage when Electron main IPC is absent. */
export function setSyncSecretAdapter(adapter: SyncSecretAdapter | null): void {
	bridgeGlobal().__lhSyncSecretAdapterOverride = adapter;
}

export function getSyncSecretAdapter(): SyncSecretAdapter {
	return bridgeGlobal().__lhSyncSecretAdapterOverride ?? defaultDesktopSecretAdapter;
}

/**
 * Startup data-format check and stamp for server boot (`instrumentation.ts`).
 * Stamps/upgrades `data-format.json` only when compatible; when incompatible
 * (or flagged by Electron pre-boot), refuses to stamp and takes a protective
 * read-only sync hold so destructive writes cannot clobber newer-schema data.
 */
export async function ensureServerDataFormat(
	dataDir: string = PATHS.data,
): Promise<{ compatible: boolean; written: boolean; message?: string }> {
	const check = checkDataFormatCompatibility(dataDir);
	const preBootReason = process.env.LH_SYNC_INCOMPATIBLE_SCHEMA?.trim();
	if (!check.compatible || preBootReason) {
		const reason = check.message ?? preBootReason ?? "Data directory uses a newer schema version than this app supports.";
		console.error(`[data-format] ${reason}`);
		await acquireSyncHold({ owner: "data-format-guard", reason, waitMs: 0 });
		return { compatible: false, written: false, message: reason };
	}
	try {
		const stamped = writeDataFormatIfCompatible(dataDir);
		return { compatible: stamped.compatible, written: stamped.written };
	} catch (error) {
		console.warn("[data-format] Could not stamp data-format.json:", error);
		return { compatible: true, written: false };
	}
}

export interface SyncReloadOptions {
	dataDir?: string;
	reason?: string;
	changedFiles?: string[];
	notifyDesktop?: boolean;
}

export interface SyncReloadResult {
	ok: boolean;
	status: number;
	reloadedAt?: string;
	compatibility: DataFormatCompatibilityResult;
	error?: string;
}

/**
 * Post-pull server reload:
 * 1. Verifies data-format.json and graph/format.json compatibility; refuses with 409 if newer.
 * 2. Refreshes in-memory server state derived from disk (custom provider, worker admission, hooks).
 * 3. Broadcasts `sync-reloaded` (plus standard list/source/job refresh events) on `/api/events`.
 */
export async function reloadAfterSyncPull(options?: SyncReloadOptions): Promise<SyncReloadResult> {
	const dataDir = options?.dataDir ?? PATHS.data;
	const compatibility = checkDataFormatCompatibility(dataDir);
	if (!compatibility.compatible) {
		return {
			ok: false,
			status: 409,
			compatibility,
			error: compatibility.message ?? "Pulled data uses a newer schema version than this app supports.",
		};
	}

	// Refresh in-memory settings-derived caches from disk.
	try {
		syncCustomProvider();
	} catch (error) {
		console.warn("[sync-reload] custom provider refresh failed:", error);
	}
	try {
		refreshWorkerRequestAdmission();
	} catch (error) {
		console.warn("[sync-reload] worker request admission refresh failed:", error);
	}

	const reloadedAt = new Date().toISOString();
	emit("sync-reloaded", {
		timestamp: reloadedAt,
		...(options?.reason ? { reason: options.reason } : {}),
		...(options?.changedFiles ? { changedFiles: options.changedFiles } : {}),
	});
	// Also emit existing notify-then-fetch signals so native sidebar/graph/jobs views refetch immediately.
	emit("chats-changed", {});
	emit("sources-changed", {});
	emit("jobs-changed", {});

	if (options?.notifyDesktop !== false && desktopIpcAvailable()) {
		try {
			process.send!({
				channel: SYNC_LIFECYCLE_IPC_CHANNEL,
				op: "reloaded",
				timestamp: reloadedAt,
				reason: options?.reason,
			});
		} catch {
			/* desktop parent notification is best effort */
		}
	}

	return {
		ok: true,
		status: 200,
		reloadedAt,
		compatibility,
	};
}

/** Build the additive `ctx.host` surface for a single plugin backend activation. */
export function createPluginHostServices(options: {
	pluginId: string;
	dataDir?: string;
	signal: AbortSignal;
	cleanup: (fn: () => void | Promise<void>) => void;
}): PluginHostServices {
	const { pluginId, signal, cleanup } = options;
	const defaultDataDir = options.dataDir ?? PATHS.data;
	const heldTokens = new Set<string>();

	cleanup(() => {
		for (const token of [...heldTokens]) {
			releaseSyncHold(token);
			heldTokens.delete(token);
		}
	});

	const requireActive = () => {
		if (signal.aborted) {
			throw new Error("Plugin activation is no longer active");
		}
	};

	return {
		async acquireHold({ reason, waitMs }): Promise<PluginSyncHoldResult> {
			requireActive();
			const result = await acquireSyncHold({ reason, owner: pluginId, waitMs });
			if (!result.ok) {
				return { ok: false, busy: true, activeWork: result.activeWork };
			}
			if (signal.aborted) {
				releaseSyncHold(result.token);
				throw new Error("Plugin activation is no longer active");
			}
			heldTokens.add(result.token);
			return {
				ok: true,
				token: result.token,
				reason: result.hold.reason,
				release() {
					heldTokens.delete(result.token);
					releaseSyncHold(result.token);
				},
			};
		},
		onIdle(listener, idleOpts) {
			requireActive();
			if (typeof listener !== "function") {
				throw new Error("Invalid idle listener");
			}
			let active = true;
			const off = onSyncIdle(() => {
				if (!active || signal.aborted) return;
				try {
					listener();
				} catch (error) {
					console.error(`[plugin ${pluginId}] idle listener failed:`, error);
				}
			}, idleOpts);
			const unsubscribe = () => {
				if (!active) return;
				active = false;
				off();
			};
			cleanup(unsubscribe);
			return unsubscribe;
		},
		checkDataFormat(dataDir?: string) {
			return checkDataFormatCompatibility(dataDir ?? defaultDataDir);
		},
		async requestReload(reloadOpts): Promise<PluginReloadResult> {
			requireActive();
			const result = await reloadAfterSyncPull({
				dataDir: defaultDataDir,
				reason: reloadOpts?.reason ?? `plugin:${pluginId}`,
				changedFiles: reloadOpts?.changedFiles,
			});
			return {
				ok: result.ok,
				status: result.status,
				...(result.error ? { error: result.error } : {}),
			};
		},
		async getSyncSecret(key: string) {
			requireActive();
			return getSyncSecretAdapter().get(key);
		},
		async setSyncSecret(key: string, value: string) {
			requireActive();
			await getSyncSecretAdapter().set(key, value);
		},
		async hasSyncSecret(key: string) {
			requireActive();
			return getSyncSecretAdapter().has(key);
		},
		async deleteSyncSecret(key: string) {
			requireActive();
			return getSyncSecretAdapter().delete(key);
		},
	};
}
