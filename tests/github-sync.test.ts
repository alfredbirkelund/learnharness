import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, afterEach } from "node:test";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";

import {
	CURRENT_DATA_FORMAT,
	evaluateDataFormatCompatibility,
	mergeDataFormatWithoutDowngrade,
	createSyncHoldRegistry,
	resetSyncHoldForTest,
	beginWork,
	acquireSyncHold,
	releaseSyncHold,
	isSyncHeld,
	onSyncIdle,
	SyncHoldError,
	isSyncHoldError,
	subscribe,
	type ServerEvent,
} from "../src/core/index.ts";
import { checkDataFormatCompatibility, writeDataFormatIfCompatible } from "../src/store/data-format.ts";
import {
	reloadAfterSyncPull,
	setSyncSecretAdapter,
	createPluginHostServices,
} from "../src/server/sync-hold.ts";
import { handleChatInput } from "../src/server/chat-handler.ts";
import { eventsResponse } from "../src/server/events-stream.ts";
import { createPluginHost } from "../src/server/plugin-host.ts";
import { GET as holdGET, POST as holdPOST } from "../app/api/sync/hold/route.ts";
import { POST as reloadPOST } from "../app/api/sync/reload/route.ts";
import { proxy } from "../proxy.ts";

const require = createRequire(import.meta.url);
const {
	createSyncSecretsStore,
	attachSyncSecretsChild,
	registerSyncSecretsIPC,
	SYNC_SECRETS_IPC_CHANNEL,
} = require("../electron/sync-secrets.cjs");
const {
	DEFAULT_PRE_BOOT_TIMEOUT_MS,
	DEFAULT_QUIT_TIMEOUT_MS,
	checkDataFormatCompatibility: electronCheckDataFormat,
	runPreBootPull,
	reloadAfterPull,
	createSyncLifecycle,
} = require("../electron/sync-lifecycle.cjs");

const MAX_SYNC_FILE_BYTES = 10 * 1024 * 1024;
const MANDATORY_GITIGNORE = [
	"# Never sync credentials or local models",
	"auth.json",
	"*-credentials.json",
	"dictation/models/",
	"*.onnx",
	"*.bin",
	"*.tmp",
	".sync-lock",
	"",
].join("\n");

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "LearnHarness Test",
			GIT_AUTHOR_EMAIL: "test@learnharness.local",
			GIT_COMMITTER_NAME: "LearnHarness Test",
			GIT_COMMITTER_EMAIL: "test@learnharness.local",
		},
	}).trim();
}

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsure(file: string, content: string | Buffer): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function listFilesRecursive(root: string, rel = ""): string[] {
	const dir = rel ? path.join(root, rel) : root;
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".git") continue;
		const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
		if (entry.isDirectory()) out.push(...listFilesRecursive(root, nextRel));
		else if (entry.isFile()) out.push(nextRel);
	}
	return out.sort();
}

function isMandatoryExcluded(relPath: string, sizeBytes: number): boolean {
	const normalized = relPath.replace(/\\/g, "/");
	const base = path.posix.basename(normalized);
	if (normalized === "auth.json" || base === "auth.json") return true;
	if (base.endsWith("-credentials.json")) return true;
	if (normalized === "dictation/models" || normalized.startsWith("dictation/models/")) return true;
	if (base.endsWith(".onnx") || base.endsWith(".bin") || base.endsWith(".tmp")) return true;
	if (base === ".sync-lock") return true;
	if (sizeBytes > MAX_SYNC_FILE_BYTES) return true;
	return false;
}

/** Deterministic append-only JSONL union merge keyed by id / stable line key. */
function unionMergeJsonl(localText: string, remoteText: string): string {
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const source of [remoteText, localText]) {
		for (const raw of source.split(/\r?\n/)) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			let key = trimmed;
			try {
				const parsed = JSON.parse(trimmed) as { id?: unknown };
				if (typeof parsed.id === "string" && parsed.id) key = `id:${parsed.id}`;
			} catch {
				/* keep raw key */
			}
			if (!seen.has(key)) {
				seen.add(key);
				lines.push(trimmed);
			}
		}
	}
	return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/** Stage only allowed <= 10 MB files, commit, and push to origin/main. */
function stageSafeAndPush(repoDir: string, message: string): { skippedOversized: string[] } {
	writeFileEnsure(path.join(repoDir, ".gitignore"), MANDATORY_GITIGNORE);
	const skippedOversized: string[] = [];
	const toStage: string[] = [".gitignore"];
	for (const rel of listFilesRecursive(repoDir)) {
		if (rel === ".gitignore") continue;
		const full = path.join(repoDir, rel);
		const size = fs.statSync(full).size;
		if (size > MAX_SYNC_FILE_BYTES) {
			skippedOversized.push(rel);
			continue;
		}
		if (isMandatoryExcluded(rel, size)) continue;
		toStage.push(rel);
	}
	git(repoDir, ["add", "--", ...toStage]);
	const status = git(repoDir, ["status", "--porcelain"]);
	if (status.length > 0) {
		git(repoDir, ["commit", "-m", message]);
		git(repoDir, ["push", "-u", "origin", "main"]);
	}
	return { skippedOversized };
}

/** Pull from bare remote with JSONL union merge and whole-file JSON conflict-copy preservation. */
function pullAndReconcile(repoDir: string, deviceName: string): { conflicts: string[] } {
	const conflicts: string[] = [];
	git(repoDir, ["fetch", "origin", "main"]);
	const hasLocalHead = (() => {
		try {
			git(repoDir, ["rev-parse", "--verify", "HEAD"]);
			return true;
		} catch {
			return false;
		}
	})();
	if (!hasLocalHead) {
		git(repoDir, ["checkout", "-B", "main", "origin/main"]);
		return { conflicts };
	}

	const base = git(repoDir, ["merge-base", "HEAD", "origin/main"]);
	const remoteTip = git(repoDir, ["rev-parse", "origin/main"]);
	const localTip = git(repoDir, ["rev-parse", "HEAD"]);
	if (base === remoteTip) return { conflicts };
	if (base === localTip) {
		git(repoDir, ["merge", "--ff-only", "origin/main"]);
		return { conflicts };
	}

	// True divergence: snapshot local files before taking remote tree, then reconcile per-file.
	const localFiles = new Map<string, string>();
	for (const rel of listFilesRecursive(repoDir)) {
		localFiles.set(rel, fs.readFileSync(path.join(repoDir, rel), "utf8"));
	}
	const changedRemote = new Set(
		git(repoDir, ["diff", "--name-only", base, remoteTip]).split("\n").filter(Boolean),
	);
	const changedLocal = new Set(
		git(repoDir, ["diff", "--name-only", base, localTip]).split("\n").filter(Boolean),
	);

	git(repoDir, ["reset", "--hard", "origin/main"]);

	for (const rel of changedLocal) {
		const localContent = localFiles.get(rel);
		if (localContent === undefined) continue;
		const fullPath = path.join(repoDir, rel);
		if (!changedRemote.has(rel)) {
			writeFileEnsure(fullPath, localContent);
			continue;
		}
		const remoteContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
		if (localContent === remoteContent) continue;

		if (rel.startsWith("graph/") && rel.endsWith(".jsonl")) {
			writeFileEnsure(fullPath, unionMergeJsonl(localContent, remoteContent));
		} else if (rel.endsWith(".json")) {
			const ext = ".json";
			const stem = rel.slice(0, -ext.length);
			const ts = new Date().toISOString().replace(/[:.]/g, "-");
			const conflictRel = `${stem}.conflict-${deviceName}-${ts}${ext}`;
			writeFileEnsure(path.join(repoDir, conflictRel), localContent);
			conflicts.push(conflictRel);
		}
	}
	return { conflicts };
}

afterEach(() => {
	resetSyncHoldForTest();
	setSyncSecretAdapter(null);
});

describe("GitHub data sync host seams (PR 3)", () => {
	it("syncs chats + graph JSONL from Device A to Device B via pre-boot pull against a local bare repo", async () => {
		const root = makeTempDir("lh-sync-e2e-");
		try {
			const bare = path.join(root, "remote.git");
			const deviceA = path.join(root, "deviceA");
			const deviceB = path.join(root, "deviceB");
			fs.mkdirSync(bare, { recursive: true });
			fs.mkdirSync(deviceA, { recursive: true });
			fs.mkdirSync(deviceB, { recursive: true });
			git(bare, ["init", "--bare", "--initial-branch=main"]);

			// Initialize Device A repo connected to bare remote.
			git(deviceA, ["init", "-b", "main"]);
			git(deviceA, ["remote", "add", "origin", bare]);

			const chatA = {
				id: "chat_sync_a1",
				title: "Duration & Convexity",
				createdAt: "2026-12-17T10:00:00.000Z",
				updatedAt: "2026-12-17T10:05:00.000Z",
				version: 2,
				messages: [{ id: "m1", role: "user", content: "Explain bond duration", timestamp: 1700000000000 }],
			};
			const nodeA = {
				id: "n_dur1",
				name: "Macaulay duration",
				statement: "Weighted average time to cash flows.",
				aliases: [],
				createdAt: "2026-12-17T10:05:00.000Z",
				provenance: [{ chatId: "chat_sync_a1", messageId: "m1" }],
			};
			writeFileEnsure(path.join(deviceA, "chats", "chat_sync_a1.json"), JSON.stringify(chatA, null, "\t"));
			writeFileEnsure(path.join(deviceA, "graph", "nodes.jsonl"), `${JSON.stringify(nodeA)}\n`);
			writeFileEnsure(path.join(deviceA, "graph", "format.json"), `${JSON.stringify({ version: 1 }, null, "\t")}\n`);
			const stamped = writeDataFormatIfCompatible(deviceA);
			assert.equal(stamped.compatible, true);
			assert.equal(stamped.written, true);
			stageSafeAndPush(deviceA, "deviceA initial sync");

			// Device B runs pre-boot pull BEFORE server loads.
			git(deviceB, ["init", "-b", "main"]);
			git(deviceB, ["remote", "add", "origin", bare]);

			const preBootResult = await runPreBootPull({
				dataDir: deviceB,
				timeoutMs: DEFAULT_PRE_BOOT_TIMEOUT_MS,
				runner: async ({ dataDir }: { dataDir: string }) => {
					pullAndReconcile(dataDir, "deviceB");
				},
			});
			assert.equal(preBootResult.ok, true);
			assert.equal(preBootResult.compatible, true);
			assert.equal(preBootResult.timedOut, false);

			const pulledChat = JSON.parse(fs.readFileSync(path.join(deviceB, "chats", "chat_sync_a1.json"), "utf8"));
			assert.deepEqual(pulledChat, chatA);
			const pulledNodes = fs.readFileSync(path.join(deviceB, "graph", "nodes.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
			assert.deepEqual(pulledNodes, [nodeA]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("union-merges concurrent graph JSONL additions and preserves diverging chats as conflict copies", () => {
		const root = makeTempDir("lh-sync-merge-");
		try {
			const bare = path.join(root, "remote.git");
			const deviceA = path.join(root, "deviceA");
			const deviceB = path.join(root, "deviceB");
			fs.mkdirSync(bare, { recursive: true });
			fs.mkdirSync(deviceA, { recursive: true });
			fs.mkdirSync(deviceB, { recursive: true });
			git(bare, ["init", "--bare", "--initial-branch=main"]);

			// Shared baseline on Device A -> bare -> Device B
			git(deviceA, ["init", "-b", "main"]);
			git(deviceA, ["remote", "add", "origin", bare]);
			const baseNode = { id: "n_base", name: "Base", statement: "Base proposition", aliases: [], createdAt: "2026-12-17T09:00:00Z", provenance: [] };
			const baseChat = { id: "chat_dual", title: "Dual Edit", version: 2, createdAt: "2026-12-17T09:00:00Z", updatedAt: "2026-12-17T09:00:00Z", messages: [{ id: "m0", text: "start" }] };
			writeFileEnsure(path.join(deviceA, "graph", "nodes.jsonl"), `${JSON.stringify(baseNode)}\n`);
			writeFileEnsure(path.join(deviceA, "chats", "chat_dual.json"), JSON.stringify(baseChat, null, "\t"));
			stageSafeAndPush(deviceA, "baseline");

			git(deviceB, ["init", "-b", "main"]);
			git(deviceB, ["remote", "add", "origin", bare]);
			pullAndReconcile(deviceB, "deviceB");

			// Device B edits online and pushes while Device A is offline.
			const nodeB = { id: "n_from_b", name: "From B", statement: "B proposition", aliases: [], createdAt: "2026-12-17T09:10:00Z", provenance: [] };
			fs.appendFileSync(path.join(deviceB, "graph", "nodes.jsonl"), `${JSON.stringify(nodeB)}\n`);
			const chatB = { ...baseChat, updatedAt: "2026-12-17T09:10:00Z", messages: [...baseChat.messages, { id: "mB", text: "edit on B" }] };
			writeFileEnsure(path.join(deviceB, "chats", "chat_dual.json"), JSON.stringify(chatB, null, "\t"));
			stageSafeAndPush(deviceB, "deviceB edit");

			// Device A edits offline concurrently.
			const nodeA = { id: "n_from_a", name: "From A", statement: "A proposition", aliases: [], createdAt: "2026-12-17T09:12:00Z", provenance: [] };
			fs.appendFileSync(path.join(deviceA, "graph", "nodes.jsonl"), `${JSON.stringify(nodeA)}\n`);
			const chatA = { ...baseChat, updatedAt: "2026-12-17T09:12:00Z", messages: [...baseChat.messages, { id: "mA", text: "edit on A" }] };
			writeFileEnsure(path.join(deviceA, "chats", "chat_dual.json"), JSON.stringify(chatA, null, "\t"));
			git(deviceA, ["add", "graph/nodes.jsonl", "chats/chat_dual.json"]);
			git(deviceA, ["commit", "-m", "deviceA offline edit"]);

			// Device A comes back online and pulls/reconciles.
			const { conflicts } = pullAndReconcile(deviceA, "deviceA");

			// JSONL union-merged all 3 nodes with zero duplicates.
			const mergedNodes = fs
				.readFileSync(path.join(deviceA, "graph", "nodes.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { id: string });
			assert.deepEqual(
				mergedNodes.map((n) => n.id).sort(),
				["n_base", "n_from_a", "n_from_b"],
			);

			// Conflicting chat preserved BOTH remote canonical AND local conflict copy!
			assert.equal(conflicts.length, 1);
			assert.match(conflicts[0]!, /^chats\/chat_dual\.conflict-deviceA-.*\.json$/);
			const canonicalChat = JSON.parse(fs.readFileSync(path.join(deviceA, "chats", "chat_dual.json"), "utf8"));
			const conflictCopy = JSON.parse(fs.readFileSync(path.join(deviceA, conflicts[0]!), "utf8"));
			assert.equal(canonicalChat.messages.at(-1).id, "mB");
			assert.equal(conflictCopy.messages.at(-1).id, "mA");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces exclusive idle-hold during active work, blocks mutations with 503, triggers idle only on work drain, and broadcasts sync-reloaded on /api/events", async () => {
		const registry = createSyncHoldRegistry({ emitEvents: false });
		let idleFires = 0;
		const offIdle = registry.onSyncIdle(() => {
			idleFires++;
		}, { debounceMs: 30 });

		// 1. Active work blocks hold acquisition until released.
		const releaseTurn = registry.beginWork("turn", "chat_1");
		const busyRes = await registry.acquireSyncHold({ reason: "Pulling from GitHub", owner: "learnharness-github-sync", waitMs: 25 });
		assert.equal(busyRes.ok, false);
		if (!busyRes.ok) {
			assert.equal(busyRes.busy, true);
			assert.equal(busyRes.activeWork.length, 1);
			assert.equal(busyRes.activeWork[0]!.kind, "turn");
		}

		// 2. Acquire waits for work to settle and succeeds right after settlement.
		setTimeout(() => releaseTurn(), 20);
		const acquired = await registry.acquireSyncHold({ reason: "Pulling from GitHub", owner: "learnharness-github-sync", waitMs: 500 });
		assert.equal(acquired.ok, true);
		assert.equal(registry.isSyncHeld(), true);

		// 3. New work fails with SyncHoldError (status 503) while held.
		assert.throws(
			() => registry.beginWork("extraction", "chat_1"),
			(err: unknown) => isSyncHoldError(err) && err.status === 503 && err instanceof SyncHoldError,
		);

		// 4. Releasing a hold NEVER triggers onSyncIdle.
		if (acquired.ok) {
			assert.equal(registry.releaseSyncHold(acquired.token), true);
		}
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(idleFires, 0, "releasing a sync hold must never trigger onSyncIdle");

		// 5. Genuine busy -> idle work transition DOES fire debounced onSyncIdle.
		const endWork = registry.beginWork("job", "job_1");
		endWork();
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(idleFires, 1, "busy -> idle work transition fires debounced onSyncIdle once");
		offIdle();

		// 6. Test global singleton + HTTP routes + proxy 503 gating + handleChatInput 503 + SSE sync-reloaded!
		const releaseGlobalWork = beginWork("turn", "chat_live");
		const busyHttp = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "acquire", reason: "Sync pull", owner: "learnharness-github-sync", waitMs: 10 }),
			}),
		);
		assert.equal(busyHttp.status, 409);
		const busyBody = (await busyHttp.json()) as { ok: boolean; busy: boolean };
		assert.equal(busyBody.ok, false);
		assert.equal(busyBody.busy, true);

		releaseGlobalWork();
		const acquireHttp = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "acquire", reason: "Sync pull", owner: "learnharness-github-sync", waitMs: 100 }),
			}),
		);
		assert.equal(acquireHttp.status, 200);
		const { token } = (await acquireHttp.json()) as { ok: boolean; token: string };
		assert.equal(isSyncHeld(), true);

		const statusRes = holdGET(new Request("http://localhost:3000/api/sync/hold", { headers: { Host: "localhost:3000" } }));
		assert.equal(statusRes.status, 200);
		assert.equal(((await statusRes.json()) as { held: boolean }).held, true);

		// proxy.ts refuses unrelated writes with 503, allows GET reads, allows /api/sync/hold & holder plugin RPC!
		const deniedWrite = proxy(new NextRequest("http://localhost:3000/api/chats", { method: "POST", headers: { host: "localhost:3000" } }));
		assert.equal(deniedWrite.status, 503);
		const allowedRead = proxy(new NextRequest("http://localhost:3000/api/chats", { method: "GET", headers: { host: "localhost:3000" } }));
		assert.equal(allowedRead.status, 200);
		const allowedOwnerCall = proxy(
			new NextRequest("http://localhost:3000/api/plugins/learnharness-github-sync/call", {
				method: "POST",
				headers: { host: "localhost:3000" },
			}),
		);
		assert.equal(allowedOwnerCall.status, 200);

		// handleChatInput refuses turns cleanly with HTTP 503 during active hold!
		const turnRes = await handleChatInput("any_chat", { type: "text", text: "hi" });
		assert.equal(turnRes.status, 503);

		// Release hold via HTTP route.
		const releaseHttp = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "release", token }),
			}),
		);
		assert.equal(releaseHttp.status, 200);
		assert.equal(isSyncHeld(), false);

		// Verify /api/events SSE stream receives `sync-reloaded` when /api/sync/reload runs!
		const sseResponse = eventsResponse();
		const reader = sseResponse.body!.getReader();
		const receivedEvents: ServerEvent[] = [];
		const unsub = subscribe((ev) => receivedEvents.push(ev));
		try {
			const reloadRes = await reloadPOST(
				new Request("http://localhost:3000/api/sync/reload", {
					method: "POST",
					headers: { "Content-Type": "application/json", Host: "localhost:3000" },
					body: JSON.stringify({ reason: "post-pull", changedFiles: ["chats/chat_sync_a1.json"] }),
				}),
			);
			assert.equal(reloadRes.status, 200);

			const firstChunk = await reader.read();
			const chunkText = new TextDecoder().decode(firstChunk.value);
			assert.match(chunkText, /event: sync-reloaded/);
			assert.match(chunkText, /post-pull/);
			assert.ok(receivedEvents.some((e) => e.type === "sync-reloaded"));
		} finally {
			unsub();
			await reader.cancel();
		}
	});

	it("refuses newer schema versions in data-format.json and graph/format.json before reload or overwrite", async () => {
		const root = makeTempDir("lh-sync-schema-");
		try {
			// Absent stamps are compatible (backwards compatibility).
			assert.equal(checkDataFormatCompatibility(root).compatible, true);

			// Pure core evaluation checks both root stamp (including chat alias) and graph sidecar.
			const pureCheck = evaluateDataFormatCompatibility({
				dataFormat: { chat: CURRENT_DATA_FORMAT.chats + 1, graph: 1, settings: 1 },
				graphFormat: { version: CURRENT_DATA_FORMAT.graph + 2 },
			});
			assert.equal(pureCheck.compatible, false);
			assert.equal(pureCheck.incompatible.length, 2);

			// Never downgrades existing versions when merging.
			const merged = mergeDataFormatWithoutDowngrade({ chats: CURRENT_DATA_FORMAT.chats, graph: 1, settings: 1 });
			assert.deepEqual(merged, CURRENT_DATA_FORMAT);

			// Write future data-format.json to disk.
			writeFileEnsure(
				path.join(root, "data-format.json"),
				JSON.stringify({ chats: CURRENT_DATA_FORMAT.chats + 5, graph: 1, settings: 1 }, null, "\t"),
			);

			const compat = checkDataFormatCompatibility(root);
			assert.equal(compat.compatible, false);
			assert.equal(compat.incompatible[0]!.area, "chats");
			assert.equal(compat.incompatible[0]!.found, CURRENT_DATA_FORMAT.chats + 5);

			// writeDataFormatIfCompatible must NOT overwrite or downgrade!
			const writeRes = writeDataFormatIfCompatible(root);
			assert.equal(writeRes.compatible, false);
			assert.equal(writeRes.written, false);
			const stillFuture = JSON.parse(fs.readFileSync(path.join(root, "data-format.json"), "utf8"));
			assert.equal(stillFuture.chats, CURRENT_DATA_FORMAT.chats + 5);

			// Server reload refuses with HTTP 409 and emits NO sync-reloaded event.
			const seen: ServerEvent[] = [];
			const unsub = subscribe((ev) => seen.push(ev));
			try {
				const reload = await reloadAfterSyncPull({ dataDir: root, reason: "pull", notifyDesktop: false });
				assert.equal(reload.ok, false);
				assert.equal(reload.status, 409);
				assert.equal(seen.some((e) => e.type === "sync-reloaded"), false);
			} finally {
				unsub();
			}

			// Electron lifecycle reloadAfterPull and pre-boot check also refuse newer schema!
			assert.equal(electronCheckDataFormat(root).compatible, false);
			const electronReload = await reloadAfterPull({ dataDir: root });
			assert.equal(electronReload.ok, false);
			assert.equal(electronReload.status, 409);

			const preBoot = await runPreBootPull({ dataDir: root, runner: async () => {} });
			assert.equal(preBoot.compatible, false);
			assert.ok(typeof preBoot.startupWarning === "string" && preBoot.startupWarning.includes("chats"));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("strictly excludes credentials, dictation models, *.onnx, and >10 MB files, and encrypts sync secrets outside LH_DATA_DIR", async () => {
		const root = makeTempDir("lh-sync-exclusions-");
		try {
			const bare = path.join(root, "remote.git");
			const deviceA = path.join(root, "deviceA");
			const deviceB = path.join(root, "deviceB");
			const userData = path.join(root, "userData");
			fs.mkdirSync(bare, { recursive: true });
			fs.mkdirSync(deviceA, { recursive: true });
			fs.mkdirSync(deviceB, { recursive: true });
			fs.mkdirSync(userData, { recursive: true });
			git(bare, ["init", "--bare", "--initial-branch=main"]);
			git(deviceA, ["init", "-b", "main"]);
			git(deviceA, ["remote", "add", "origin", bare]);

			// Create sensitive, model, binary, temp, lock, and >10 MB files alongside a real chat.
			writeFileEnsure(path.join(deviceA, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test-secret" }));
			writeFileEnsure(path.join(deviceA, "chatgpt-credentials.json"), JSON.stringify({ token: "secret" }));
			writeFileEnsure(path.join(deviceA, "foo-credentials.json"), JSON.stringify({ token: "secret2" }));
			writeFileEnsure(path.join(deviceA, "dictation", "models", "parakeet.onnx"), Buffer.from("fake-onnx-model"));
			writeFileEnsure(path.join(deviceA, "custom.onnx"), Buffer.from("fake-onnx-2"));
			writeFileEnsure(path.join(deviceA, "weights.bin"), Buffer.from("binary"));
			writeFileEnsure(path.join(deviceA, "draft.tmp"), "temp");
			writeFileEnsure(path.join(deviceA, ".sync-lock"), "locked");
			writeFileEnsure(path.join(deviceA, "oversized-media.dat"), Buffer.alloc(10 * 1024 * 1024 + 1024, 0x61));
			writeFileEnsure(path.join(deviceA, "chats", "chat_keep.json"), JSON.stringify({ id: "chat_keep", title: "Safe", messages: [] }));

			const { skippedOversized } = stageSafeAndPush(deviceA, "safe sync");
			assert.deepEqual(skippedOversized, ["oversized-media.dat"]);

			// Verify git tracked files and Device B clone contain NONE of the forbidden/oversized files.
			git(deviceB, ["init", "-b", "main"]);
			git(deviceB, ["remote", "add", "origin", bare]);
			pullAndReconcile(deviceB, "deviceB");

			const syncedFiles = listFilesRecursive(deviceB);
			assert.ok(syncedFiles.includes("chats/chat_keep.json"));
			for (const forbidden of [
				"auth.json",
				"chatgpt-credentials.json",
				"foo-credentials.json",
				"dictation/models/parakeet.onnx",
				"custom.onnx",
				"weights.bin",
				"draft.tmp",
				".sync-lock",
				"oversized-media.dat",
			]) {
				assert.equal(syncedFiles.includes(forbidden), false, `${forbidden} must never sync`);
			}

			// Verify Electron safeStorage sync secrets live outside LH_DATA_DIR, mode 0600, ciphertext-only!
			const secretFile = path.join(userData, "sync-secrets.json");
			const mockSafeStorage = {
				isEncryptionAvailable: () => true,
				encryptString: (plain: string) => Buffer.from(`ENC::${Buffer.from(plain, "utf8").toString("hex")}`, "utf8"),
				decryptString: (buf: Buffer) => {
					const s = buf.toString("utf8");
					assert.ok(s.startsWith("ENC::"));
					return Buffer.from(s.slice(5), "hex").toString("utf8");
				},
			};
			const store = createSyncSecretsStore({ file: secretFile, safeStorage: mockSafeStorage });
			assert.equal(store.isAvailable(), true);
			store.set("github-oauth-token", "gho_super_secret_token_12345");
			assert.equal(store.has("github-oauth-token"), true);
			assert.equal(store.get("github-oauth-token"), "gho_super_secret_token_12345");

			// Ciphertext only on disk, strictly outside LH_DATA_DIR, mode 0600 on POSIX!
			const rawDisk = fs.readFileSync(secretFile, "utf8");
			assert.equal(rawDisk.includes("gho_super_secret_token_12345"), false);
			assert.equal(secretFile.startsWith(deviceA), false);
			if (process.platform !== "win32") {
				assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
			}

			// Verify private child IPC works (server reads token without renderer ever getting plaintext).
			const fakeChild = new EventEmitter() as EventEmitter & { connected: boolean; send: (msg: unknown) => void };
			fakeChild.connected = true;
			const replies: Record<string, unknown>[] = [];
			fakeChild.send = (msg: unknown) => replies.push(msg as Record<string, unknown>);
			const bridge = attachSyncSecretsChild(fakeChild, store);
			fakeChild.emit("message", { channel: SYNC_SECRETS_IPC_CHANNEL, id: "req1", op: "get", key: "github-oauth-token" });
			assert.equal(replies.length, 1);
			assert.equal(replies[0]!.ok, true);
			assert.equal(replies[0]!.value, "gho_super_secret_token_12345");
			bridge.dispose();

			// Verify renderer IPC registers ONLY set/has/delete (never get) and enforces trustedSender!
			const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
			const fakeWin = { id: 1 };
			registerSyncSecretsIPC({
				ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => ipcHandlers.set(ch, fn) },
				BrowserWindow: { fromWebContents: (sender: unknown) => (sender === "trusted" ? fakeWin : null) },
				trustedAppWindows: new Set([fakeWin]),
				origin: "http://127.0.0.1:4321",
				store,
				trustedSender: (ev: { sender: unknown }) => ev.sender === "trusted",
			});
			assert.deepEqual([...ipcHandlers.keys()].sort(), ["lh:sync:secret-delete", "lh:sync:secret-has", "lh:sync:secret-set"]);
			assert.deepEqual(ipcHandlers.get("lh:sync:secret-has")!({ sender: "trusted" }, "github-oauth-token"), { ok: true, has: true });
			assert.throws(() => ipcHandlers.get("lh:sync:secret-has")!({ sender: "evil" }, "github-oauth-token"), /Untrusted/);

			// Refuses plaintext fallback when safeStorage is unavailable.
			const brokenStore = createSyncSecretsStore({
				file: path.join(userData, "broken.json"),
				safeStorage: { isEncryptionAvailable: () => false },
			});
			assert.throws(() => brokenStore.set("k", "v"), /safeStorage/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("respects the 5s on-quit timeout without hanging when remote stalls, and exposes ctx.host to plugins", async () => {
		assert.equal(DEFAULT_QUIT_TIMEOUT_MS, 5_000);
		assert.equal(DEFAULT_PRE_BOOT_TIMEOUT_MS, 8_000);

		const lifecycle = createSyncLifecycle({ dataDir: os.tmpdir(), quitTimeoutMs: 120 });
		let prevented = false;
		let killed = false;
		let quitCalled = false;
		let signalAborted = false;

		const start = Date.now();
		const outcome = await lifecycle.handleBeforeQuit(
			{ preventDefault: () => { prevented = true; } },
			{
				timeoutMs: 120,
				runPush: ({ signal }: { signal: AbortSignal }) =>
					new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => {
							signalAborted = true;
							resolve();
						}, { once: true });
					}),
				killServer: () => { killed = true; },
				quit: () => { quitCalled = true; },
			},
		);
		const elapsed = Date.now() - start;

		assert.equal(prevented, true);
		assert.equal(outcome.timedOut, true);
		assert.equal(signalAborted, true);
		assert.equal(killed, true);
		assert.equal(quitCalled, true);
		assert.ok(elapsed < 1500, `on-quit push must abort promptly after timeout (took ${elapsed}ms)`);

		// Pre-boot pull also never blocks launch when remote stalls.
		const preBootTimeout = await runPreBootPull({
			dataDir: os.tmpdir(),
			timeoutMs: 80,
			runner: () => new Promise<void>(() => {}),
		});
		assert.equal(preBootTimeout.timedOut, true);
		assert.equal(preBootTimeout.compatible, true);

		// Verify additive ctx.host services work via createPluginHost!
		const root = makeTempDir("lh-sync-plugin-host-");
		try {
			const pluginsDir = path.join(root, "plugins");
			fs.mkdirSync(pluginsDir, { recursive: true });
			fs.writeFileSync(path.join(root, "plugins-state.json"), JSON.stringify({ version: 1, enabled: {}, communityEnabled: true }));
			const dist = path.join(pluginsDir, "sync-test", "dist");
			fs.mkdirSync(dist, { recursive: true });
			fs.writeFileSync(
				path.join(dist, "manifest.json"),
				JSON.stringify({ apiVersion: 1, id: "sync-test", name: "Sync Test", version: "0.1.0", minAppVersion: "0.9.2", backend: "backend.cjs" }),
			);
			fs.writeFileSync(
				path.join(dist, "backend.cjs"),
				`
				let quitRan = false;
				exports.activate = (ctx) => {
					ctx.handle("testHost", async () => {
						await ctx.host.setSyncSecret("token", "abc");
						const token = await ctx.host.getSyncSecret("token");
						const hold = await ctx.host.acquireHold({ reason: "plugin-test", waitMs: 50 });
						const heldDuring = hold.ok;
						if (hold.ok) hold.release();
						const fmt = ctx.host.checkDataFormat();
						return { token, heldDuring, compatible: fmt.compatible };
					});
					ctx.handle("didQuitRun", () => quitRan);
				};
				exports.beforeQuit = async () => { quitRan = true; };
				`,
			);

			const memSecrets = new Map<string, string>();
			setSyncSecretAdapter({
				async get(k) { return memSecrets.get(k) ?? null; },
				async set(k, v) { memSecrets.set(k, v); },
				async has(k) { return memSecrets.has(k); },
				async delete(k) { return memSecrets.delete(k); },
			});

			const host = createPluginHost({
				directory: pluginsDir,
				appVersion: "0.9.2",
				createServices: () => ({
					learning: { directory: root } as never,
					inference: {} as never,
					agents: { dispose: async () => {} } as never,
					workers: { dispose: async () => {} } as never,
					createBackgroundTool() { throw new Error("unused"); },
				}),
				createHostServices: ({ manifest, signal, cleanup }) =>
					createPluginHostServices({ pluginId: manifest.id, dataDir: root, signal, cleanup }),
			});
			try {
				await host.initialize();
				await host.setEnabled("sync-test", true);
				const res = (await host.call("sync-test", "testHost")) as { token: string; heldDuring: boolean; compatible: boolean };
				assert.deepEqual(res, { token: "abc", heldDuring: true, compatible: true });

				await host.runBeforeQuit(new AbortController().signal);
				assert.equal(await host.call("sync-test", "didQuitRun"), true);
			} finally {
				await host.dispose();
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
