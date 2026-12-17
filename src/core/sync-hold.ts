/**
 * Pure process-wide work registry and exclusive idle-hold coordinator.
 *
 * Active foreground and background work (turns, jobs, extraction, compaction,
 * side chats, plugin workers) registers via `beginWork(kind, id?)` and releases
 * in its own `finally`. Sync operations call `acquireSyncHold(...)` to drain
 * active work and block new mutating work while pulling/merging files on disk.
 *
 * `onSyncIdle` fires ONLY on genuine busy -> idle work transitions (debounced,
 * default 10s), never purely from releasing a sync hold.
 *
 * Pure core module: browser-safe, zero Node builtins, globalThis-anchored so
 * separately bundled Next route entries share one singleton.
 */

import { emit } from "./events.ts";

export type SyncWorkKind =
	| "turn"
	| "job"
	| "extraction"
	| "compaction"
	| "side-chat"
	| "plugin-worker"
	| "plugin-agent"
	| "plugin-inference";

export interface ActiveSyncWork {
	readonly id: string;
	readonly kind: SyncWorkKind;
	readonly startedAt: number;
}

export interface PublicSyncHoldInfo {
	readonly owner: string;
	readonly reason: string;
	readonly acquiredAt: number;
}

export interface SyncHoldInfo extends PublicSyncHoldInfo {
	readonly token: string;
}

export interface SyncHoldStatus {
	readonly held: boolean;
	readonly hold: PublicSyncHoldInfo | null;
	readonly activeWork: readonly ActiveSyncWork[];
}

export interface AcquireSyncHoldOptions {
	reason: string;
	owner?: string;
	waitMs?: number;
}

export type AcquireSyncHoldResult =
	| {
			readonly ok: true;
			readonly token: string;
			readonly hold: SyncHoldInfo;
			release(): boolean;
	  }
	| {
			readonly ok: false;
			readonly busy: true;
			readonly activeWork: readonly ActiveSyncWork[];
			readonly heldBy?: PublicSyncHoldInfo;
	  };

export interface OnSyncIdleOptions {
	debounceMs?: number;
}

export const DEFAULT_SYNC_IDLE_DEBOUNCE_MS = 10_000;

const SYNC_HOLD_ERROR_BRAND = Symbol.for("learnharness.sync-hold-error");

/** Thrown when mutating work or a new turn is attempted while a sync hold is active. */
export class SyncHoldError extends Error {
	readonly status = 503;
	readonly code = "sync_hold" as const;
	readonly hold: PublicSyncHoldInfo;

	constructor(hold: PublicSyncHoldInfo) {
		super(`${hold.reason}. Changes are temporarily paused while sync completes; try again in a moment.`);
		this.name = "SyncHoldError";
		this.hold = { owner: hold.owner, reason: hold.reason, acquiredAt: hold.acquiredAt };
		Object.defineProperty(this, SYNC_HOLD_ERROR_BRAND, { value: true });
	}
}

/** Cross-bundle brand check matching PluginHostError's pattern. */
export function isSyncHoldError(error: unknown): error is SyncHoldError {
	if (!error || typeof error !== "object") return false;
	try {
		return (error as Record<symbol, unknown>)[SYNC_HOLD_ERROR_BRAND] === true;
	} catch {
		return false;
	}
}

function generateToken(): string {
	if (typeof globalThis.crypto?.randomUUID === "function") {
		return globalThis.crypto.randomUUID();
	}
	return `hold_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
	if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
		timer.unref();
	}
}

function publicHoldInfo(hold: SyncHoldInfo): PublicSyncHoldInfo {
	return { owner: hold.owner, reason: hold.reason, acquiredAt: hold.acquiredAt };
}

interface IdleListenerEntry {
	cb: () => void;
	debounceMs: number;
	timer: ReturnType<typeof setTimeout> | null;
}

export interface SyncHoldRegistry {
	beginWork(kind: SyncWorkKind, id?: string): () => void;
	isSyncHeld(): boolean;
	getSyncHold(): SyncHoldInfo | null;
	getSyncHoldStatus(): SyncHoldStatus;
	getActiveSyncWork(): ActiveSyncWork[];
	assertNotSyncHeld(): void;
	acquireSyncHold(options: AcquireSyncHoldOptions): Promise<AcquireSyncHoldResult>;
	releaseSyncHold(token: string): boolean;
	forceReleaseSyncHold(): boolean;
	onSyncIdle(cb: () => void, options?: OnSyncIdleOptions): () => void;
	onSyncHoldReleased(cb: () => void): () => void;
	resetForTest(): void;
}

export function createSyncHoldRegistry(options?: { emitEvents?: boolean }): SyncHoldRegistry {
	const emitEvents = options?.emitEvents !== false;
	const work = new Map<symbol, ActiveSyncWork>();
	let hold: SyncHoldInfo | null = null;
	const idleListeners = new Set<IdleListenerEntry>();
	const drainWaiters = new Set<() => void>();
	const holdReleaseListeners = new Set<() => void>();
	let nextAutoId = 1;

	function listActiveWork(): ActiveSyncWork[] {
		return [...work.values()].map((entry) => ({ ...entry }));
	}

	function clearIdleTimers(): void {
		for (const entry of idleListeners) {
			if (entry.timer !== null) {
				clearTimeout(entry.timer);
				entry.timer = null;
			}
		}
	}

	function scheduleIdleTimers(): void {
		if (work.size > 0 || hold !== null) return;
		for (const entry of idleListeners) {
			if (entry.timer !== null) clearTimeout(entry.timer);
			entry.timer = setTimeout(() => {
				entry.timer = null;
				if (work.size > 0 || hold !== null) return;
				if (!idleListeners.has(entry)) return;
				try {
					entry.cb();
				} catch (error) {
					console.error("[sync-hold] idle listener failed:", error);
				}
			}, entry.debounceMs);
			unrefTimer(entry.timer);
		}
	}

	function notifyDrainWaiters(): void {
		for (const wake of [...drainWaiters]) {
			try {
				wake();
			} catch {
				/* isolate waiter notifications */
			}
		}
	}

	function notifyHoldReleaseListeners(): void {
		for (const listener of [...holdReleaseListeners]) {
			try {
				listener();
			} catch {
				/* isolate release listeners */
			}
		}
	}

	function emitHoldChanged(): void {
		if (!emitEvents) return;
		if (hold) {
			emit("sync-hold-changed", { held: true, owner: hold.owner, reason: hold.reason });
		} else {
			emit("sync-hold-changed", { held: false });
		}
	}

	function beginWork(kind: SyncWorkKind, id?: string): () => void {
		if (hold !== null) {
			throw new SyncHoldError(publicHoldInfo(hold));
		}
		const key = Symbol(kind);
		const entry: ActiveSyncWork = {
			id: id && id.trim().length > 0 ? id : `${kind}_${nextAutoId++}`,
			kind,
			startedAt: Date.now(),
		};
		work.set(key, entry);
		clearIdleTimers();

		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (!work.delete(key)) return;
			if (work.size === 0) {
				notifyDrainWaiters();
				// Schedule debounced idle callbacks ONLY on busy -> idle work drain.
				if (hold === null) {
					scheduleIdleTimers();
				}
			}
		};
	}

	function isSyncHeld(): boolean {
		return hold !== null;
	}

	function getSyncHold(): SyncHoldInfo | null {
		return hold ? { ...hold } : null;
	}

	function getSyncHoldStatus(): SyncHoldStatus {
		return {
			held: hold !== null,
			hold: hold ? publicHoldInfo(hold) : null,
			activeWork: listActiveWork(),
		};
	}

	function assertNotSyncHeld(): void {
		if (hold !== null) {
			throw new SyncHoldError(publicHoldInfo(hold));
		}
	}

	function releaseSyncHold(token: string): boolean {
		if (!hold || hold.token !== token) return false;
		hold = null;
		// Releasing a hold MUST NOT schedule onSyncIdle callbacks.
		emitHoldChanged();
		notifyDrainWaiters();
		notifyHoldReleaseListeners();
		return true;
	}

	function forceReleaseSyncHold(): boolean {
		if (!hold) return false;
		hold = null;
		emitHoldChanged();
		notifyDrainWaiters();
		notifyHoldReleaseListeners();
		return true;
	}

	function tryClaim(reason: string, owner: string): AcquireSyncHoldResult | null {
		if (work.size > 0 || hold !== null) return null;
		const token = generateToken();
		const claimed: SyncHoldInfo = {
			token,
			owner,
			reason,
			acquiredAt: Date.now(),
		};
		hold = claimed;
		clearIdleTimers();
		emitHoldChanged();
		return {
			ok: true,
			token,
			hold: { ...claimed },
			release: () => releaseSyncHold(token),
		};
	}

	async function acquireSyncHold(opts: AcquireSyncHoldOptions): Promise<AcquireSyncHoldResult> {
		const reason = typeof opts?.reason === "string" && opts.reason.trim() ? opts.reason.trim() : "Sync in progress";
		const owner = typeof opts?.owner === "string" && opts.owner.trim() ? opts.owner.trim() : "sync";
		const waitMs = typeof opts?.waitMs === "number" && Number.isFinite(opts.waitMs) && opts.waitMs > 0 ? opts.waitMs : 0;

		const immediate = tryClaim(reason, owner);
		if (immediate) return immediate;

		if (waitMs === 0) {
			return {
				ok: false,
				busy: true,
				activeWork: listActiveWork(),
				...(hold ? { heldBy: publicHoldInfo(hold) } : {}),
			};
		}

		return new Promise<AcquireSyncHoldResult>((resolve) => {
			let settled = false;
			const cleanup = () => {
				drainWaiters.delete(onDrain);
				clearTimeout(timeout);
			};
			const onDrain = () => {
				if (settled) return;
				const claimed = tryClaim(reason, owner);
				if (!claimed) return;
				settled = true;
				cleanup();
				resolve(claimed);
			};
			const timeout = setTimeout(() => {
				if (settled) return;
				const lastChance = tryClaim(reason, owner);
				settled = true;
				cleanup();
				if (lastChance) {
					resolve(lastChance);
					return;
				}
				resolve({
					ok: false,
					busy: true,
					activeWork: listActiveWork(),
					...(hold ? { heldBy: publicHoldInfo(hold) } : {}),
				});
			}, waitMs);
			unrefTimer(timeout);
			drainWaiters.add(onDrain);
		});
	}

	function onSyncIdle(cb: () => void, idleOpts?: OnSyncIdleOptions): () => void {
		const debounceMs =
			typeof idleOpts?.debounceMs === "number" && Number.isFinite(idleOpts.debounceMs) && idleOpts.debounceMs >= 0
				? idleOpts.debounceMs
				: DEFAULT_SYNC_IDLE_DEBOUNCE_MS;
		const entry: IdleListenerEntry = { cb, debounceMs, timer: null };
		idleListeners.add(entry);
		return () => {
			if (entry.timer !== null) {
				clearTimeout(entry.timer);
				entry.timer = null;
			}
			idleListeners.delete(entry);
		};
	}

	function onSyncHoldReleased(cb: () => void): () => void {
		holdReleaseListeners.add(cb);
		return () => {
			holdReleaseListeners.delete(cb);
		};
	}

	function resetForTest(): void {
		clearIdleTimers();
		work.clear();
		hold = null;
		idleListeners.clear();
		drainWaiters.clear();
		holdReleaseListeners.clear();
	}

	return {
		beginWork,
		isSyncHeld,
		getSyncHold,
		getSyncHoldStatus,
		getActiveSyncWork: listActiveWork,
		assertNotSyncHeld,
		acquireSyncHold,
		releaseSyncHold,
		forceReleaseSyncHold,
		onSyncIdle,
		onSyncHoldReleased,
		resetForTest,
	};
}

interface LhSyncHoldGlobal {
	__lhSyncHold?: SyncHoldRegistry;
}

function globalRegistry(): SyncHoldRegistry {
	const g = globalThis as typeof globalThis & LhSyncHoldGlobal;
	return (g.__lhSyncHold ??= createSyncHoldRegistry({ emitEvents: true }));
}

export function beginWork(kind: SyncWorkKind, id?: string): () => void {
	return globalRegistry().beginWork(kind, id);
}

export function isSyncHeld(): boolean {
	return globalRegistry().isSyncHeld();
}

export function getSyncHold(): SyncHoldInfo | null {
	return globalRegistry().getSyncHold();
}

export function getSyncHoldStatus(): SyncHoldStatus {
	return globalRegistry().getSyncHoldStatus();
}

export function getActiveSyncWork(): ActiveSyncWork[] {
	return globalRegistry().getActiveSyncWork();
}

export function assertNotSyncHeld(): void {
	globalRegistry().assertNotSyncHeld();
}

export function acquireSyncHold(options: AcquireSyncHoldOptions): Promise<AcquireSyncHoldResult> {
	return globalRegistry().acquireSyncHold(options);
}

export function releaseSyncHold(token: string): boolean {
	return globalRegistry().releaseSyncHold(token);
}

export function forceReleaseSyncHold(): boolean {
	return globalRegistry().forceReleaseSyncHold();
}

export function onSyncIdle(cb: () => void, options?: OnSyncIdleOptions): () => void {
	return globalRegistry().onSyncIdle(cb, options);
}

export function onSyncHoldReleased(cb: () => void): () => void {
	return globalRegistry().onSyncHoldReleased(cb);
}

export function resetSyncHoldForTest(): void {
	globalRegistry().resetForTest();
}
