import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, afterEach } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { NextRequest } from "next/server";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import corePluginIds from "../core-plugins.json";
import {
	CURRENT_DATA_FORMAT,
	evaluateDataFormatCompatibility,
	mergeDataFormatWithoutDowngrade,
	createSyncHoldRegistry,
	resetSyncHoldForTest,
	beginWork,
	acquireSyncHold,
	releaseSyncHold,
	getActiveSyncWork,
	isSyncHeld,
	onSyncIdle,
	SyncHoldError,
	isSyncHoldError,
	subscribe,
	type ChatRecord,
	type JobRecord,
	type ModelCatalogResponse,
	type PluginModelSpec,
	type ServerEvent,
} from "../src/core/index.ts";
import { checkDataFormatCompatibility, writeDataFormatIfCompatible } from "../src/store/data-format.ts";
import {
	ensureServerDataFormat,
	getSyncSecretAdapter,
	reloadAfterSyncPull,
	setSyncSecretAdapter,
	createPluginHostServices,
	SYNC_LIFECYCLE_IPC_CHANNEL,
} from "../src/server/sync-hold.ts";
import { handleChatInput } from "../src/server/chat-handler.ts";
import { deliverJobResult, discardChatDeliveries, setTurnRunner } from "../src/server/jobs.ts";
import { runPiTurn } from "../src/server/pi/ui-stream.ts";
import { stores } from "../src/server/stores.ts";
import { endTurn } from "../src/server/turn-liveness.ts";
import { runningTurn, unregisterTurn } from "../src/server/turn-runs.ts";
import { eventsResponse } from "../src/server/events-stream.ts";
import { createPluginHost } from "../src/server/plugin-host.ts";
import { createSideChatService } from "../src/server/side-chat.ts";
import { createPluginInference } from "../src/server/plugin-inference.ts";
import { createProberAgent, createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { createExtractionPipeline, NotesImportError } from "../src/agent/subagents/extraction.ts";
import { createPluginWorkerService } from "../src/agent/plugin-workers.ts";
import { createPluginAgentService } from "../src/agent/plugin-agents.ts";
import { createJobRunner } from "../src/agent/subagents/runner.ts";
import { isSensitivePath } from "../src/agent/tools/fs-shared.ts";
import { preparePluginQuestionType } from "../src/core/plugin-questions.ts";
import { newUserMessage, pendingPluginQuestionOf, type LhMessage } from "../src/core/native-messages.ts";
import { buildProbeHandoffSteer } from "../src/core/contracts.ts";
import { createPluginTaskRecordStore } from "../src/store/plugin-task-records.ts";
import { createPluginAgentRecordStore } from "../src/store/plugin-agent-records.ts";
import { GET as holdGET, POST as holdPOST } from "../app/api/sync/hold/route.ts";
import { POST as reloadPOST } from "../app/api/sync/reload/route.ts";
import { proxy } from "../proxy.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { ChatStore, GraphStore, JobStore } from "../src/core/ports.ts";

const require = createRequire(import.meta.url);
const {
	createSyncSecretsStore,
	attachSyncSecretsChild,
} = require("../electron/sync-secrets.cjs");
const {
	SUPPORTED_DATA_FORMAT,
	RESERVED_CORE_PLUGIN_IDS,
	DEFAULT_PRE_BOOT_TIMEOUT_MS,
	DEFAULT_QUIT_TIMEOUT_MS,
	checkDataFormatCompatibility: electronCheckDataFormat,
	discoverEnabledPluginBackends,
	runPreBootPull,
	reloadAfterPull,
	createSyncLifecycle,
} = require("../electron/sync-lifecycle.cjs");

const MAX_SYNC_FILE_BYTES = 10 * 1024 * 1024;
const MANDATORY_GITIGNORE = [
	"# Never sync credentials or local models",
	"auth.json",
	"credentials.json",
	"*-credentials.json",
	".env",
	".env.*",
	"sync-secrets.json",
	"dictation/models/",
	"*.onnx",
	"*.bin",
	"*.tmp",
	".sync-lock",
	"sync-conflicts/",
	"*.conflict-*",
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
	const normalized = relPath.replace(/\\/g, "/").toLowerCase();
	const base = path.posix.basename(normalized);
	if (base === "auth.json" || base === "credentials.json" || base.endsWith("-credentials.json")) return true;
	if (base === ".env" || base.startsWith(".env.") || base === "sync-secrets.json") return true;
	if (normalized === "dictation/models" || normalized.startsWith("dictation/models/")) return true;
	if (normalized === "sync-conflicts" || normalized.startsWith("sync-conflicts/")) return true;
	if (base.endsWith(".onnx") || base.endsWith(".bin") || base.endsWith(".tmp") || base.includes(".conflict-")) return true;
	if (base === ".sync-lock") return true;
	if (sizeBytes > MAX_SYNC_FILE_BYTES) return true;
	return false;
}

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

	const localFiles = new Map<string, string>();
	for (const rel of listFilesRecursive(repoDir)) {
		localFiles.set(rel, fs.readFileSync(path.join(repoDir, rel), "utf8"));
	}
	const changedRemote = new Set(git(repoDir, ["diff", "--name-only", base, remoteTip]).split("\n").filter(Boolean));
	const changedLocal = new Set(git(repoDir, ["diff", "--name-only", base, localTip]).split("\n").filter(Boolean));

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
			const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
			const conflictRel = `sync-conflicts/${stem}.conflict-${deviceName}-${ts}${ext}`;
			writeFileEnsure(path.join(repoDir, conflictRel), localContent);
			conflicts.push(conflictRel);
		}
	}
	return { conflicts };
}

function makeFakeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	provider = "fixture",
	modelId = "fixture-model",
): AssistantMessage {
	return {
		role: "assistant",
		api: "fixture" as never,
		provider,
		model: modelId,
		timestamp: Date.now(),
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
		},
		stopReason,
		content,
	};
}

function makeScriptedEngine(
	replyFactory: (callIndex: number) => AssistantMessage | Promise<AssistantMessage>,
	provider = "fixture",
	modelId = "fixture-model",
): PiEngine {
	let call = 0;
	return {
		model: {
			api: "fixture",
			provider,
			id: modelId,
			contextWindow: 32_768,
			maxTokens: 4_096,
		} as never,
		level: "off",
		streamFn: () => {
			const idx = call++;
			const stream = new AssistantMessageEventStream();
			void Promise.resolve(replyFactory(idx)).then((msg) => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
				stream.end();
			});
			return stream;
		},
	};
}

afterEach(() => {
	resetSyncHoldForTest();
	setSyncSecretAdapter(null);
	delete process.env.LH_SYNC_INCOMPATIBLE_SCHEMA;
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

	it("union-merges concurrent graph JSONL additions and preserves diverging chats under sync-conflicts/", () => {
		const root = makeTempDir("lh-sync-merge-");
		try {
			const bare = path.join(root, "remote.git");
			const deviceA = path.join(root, "deviceA");
			const deviceB = path.join(root, "deviceB");
			fs.mkdirSync(bare, { recursive: true });
			fs.mkdirSync(deviceA, { recursive: true });
			fs.mkdirSync(deviceB, { recursive: true });
			git(bare, ["init", "--bare", "--initial-branch=main"]);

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

			const nodeB = { id: "n_from_b", name: "From B", statement: "B proposition", aliases: [], createdAt: "2026-12-17T09:10:00Z", provenance: [] };
			fs.appendFileSync(path.join(deviceB, "graph", "nodes.jsonl"), `${JSON.stringify(nodeB)}\n`);
			const chatB = { ...baseChat, updatedAt: "2026-12-17T09:10:00Z", messages: [...baseChat.messages, { id: "mB", text: "edit on B" }] };
			writeFileEnsure(path.join(deviceB, "chats", "chat_dual.json"), JSON.stringify(chatB, null, "\t"));
			stageSafeAndPush(deviceB, "deviceB edit");

			const nodeA = { id: "n_from_a", name: "From A", statement: "A proposition", aliases: [], createdAt: "2026-12-17T09:12:00Z", provenance: [] };
			fs.appendFileSync(path.join(deviceA, "graph", "nodes.jsonl"), `${JSON.stringify(nodeA)}\n`);
			const chatA = { ...baseChat, updatedAt: "2026-12-17T09:12:00Z", messages: [...baseChat.messages, { id: "mA", text: "edit on A" }] };
			writeFileEnsure(path.join(deviceA, "chats", "chat_dual.json"), JSON.stringify(chatA, null, "\t"));
			git(deviceA, ["add", "graph/nodes.jsonl", "chats/chat_dual.json"]);
			git(deviceA, ["commit", "-m", "deviceA offline edit"]);

			const { conflicts } = pullAndReconcile(deviceA, "deviceA");

			const mergedNodes = fs
				.readFileSync(path.join(deviceA, "graph", "nodes.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { id: string });
			assert.deepEqual(mergedNodes.map((n) => n.id).sort(), ["n_base", "n_from_a", "n_from_b"]);

			assert.equal(conflicts.length, 1);
			assert.match(conflicts[0]!, /^sync-conflicts\/chats\/chat_dual\.conflict-deviceA-.*\.json$/);
			const canonicalChat = JSON.parse(fs.readFileSync(path.join(deviceA, "chats", "chat_dual.json"), "utf8"));
			const conflictCopy = JSON.parse(fs.readFileSync(path.join(deviceA, conflicts[0]!), "utf8"));
			assert.equal(canonicalChat.messages.at(-1).id, "mB");
			assert.equal(conflictCopy.messages.at(-1).id, "mA");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces exclusive idle-hold, authorized release rules on POST /api/sync/hold, 503 proxy gating, and sync-reloaded SSE delivery", async () => {
		const registry = createSyncHoldRegistry({ emitEvents: false });
		let idleFires = 0;
		const offIdle = registry.onSyncIdle(() => {
			idleFires++;
		}, { debounceMs: 30 });

		const releaseTurn = registry.beginWork("turn", "chat_1");
		const busyRes = await registry.acquireSyncHold({ reason: "Pulling from GitHub", owner: "learnharness-github-sync", waitMs: 25 });
		assert.equal(busyRes.ok, false);
		if (!busyRes.ok) {
			assert.equal(busyRes.busy, true);
			assert.equal(busyRes.activeWork.length, 1);
			assert.equal(busyRes.activeWork[0]!.kind, "turn");
		}

		setTimeout(() => releaseTurn(), 20);
		const acquired = await registry.acquireSyncHold({ reason: "Pulling from GitHub", owner: "learnharness-github-sync", waitMs: 500 });
		assert.equal(acquired.ok, true);
		assert.equal(registry.isSyncHeld(), true);

		assert.throws(
			() => registry.beginWork("extraction", "chat_1"),
			(err: unknown) => isSyncHoldError(err) && err.status === 503 && err instanceof SyncHoldError,
		);

		if (acquired.ok) {
			assert.equal(registry.releaseSyncHold(acquired.token), true);
		}
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(idleFires, 0, "releasing a sync hold must never trigger onSyncIdle");

		const endWork = registry.beginWork("job", "job_1");
		endWork();
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(idleFires, 1, "busy -> idle work transition fires debounced onSyncIdle once");
		offIdle();

		// Global singleton + HTTP routes + proxy 503 gating + token/owner authorization!
		const releaseGlobalWork = beginWork("turn", "chat_live");
		const busyHttp = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "acquire", reason: "Sync pull", owner: "learnharness-github-sync", waitMs: 10 }),
			}),
		);
		assert.equal(busyHttp.status, 409);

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

		// Rejects unauthenticated token-less force-release action (400) and non-owner force release (403)!
		const badAction = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "force-release" }),
			}),
		);
		assert.equal(badAction.status, 400);
		assert.equal(isSyncHeld(), true);

		const wrongOwnerForce = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "release", owner: "other-plugin", force: true }),
			}),
		);
		assert.equal(wrongOwnerForce.status, 403);
		assert.equal(isSyncHeld(), true);

		const wrongToken = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "release", token: "wrong-token" }),
			}),
		);
		assert.equal(wrongToken.status, 404);
		assert.equal(isSyncHeld(), true);

		// proxy.ts refuses unrelated writes with 503, allows GET reads, allows /api/sync/* & holder plugin RPC!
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

		const turnRes = await handleChatInput("any_chat", { type: "text", text: "hi" });
		assert.equal(turnRes.status, 503);

		// Release with valid token succeeds!
		const releaseHttp = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "release", token }),
			}),
		);
		assert.equal(releaseHttp.status, 200);
		assert.equal(isSyncHeld(), false);

		// Owner-matched force release also works when owner matches active hold!
		const reacquire = await acquireSyncHold({ reason: "Re-hold", owner: "learnharness-github-sync", waitMs: 50 });
		assert.equal(reacquire.ok, true);
		const ownerForceRelease = await holdPOST(
			new Request("http://localhost:3000/api/sync/hold", {
				method: "POST",
				headers: { "Content-Type": "application/json", Host: "localhost:3000" },
				body: JSON.stringify({ action: "release", owner: "learnharness-github-sync", force: true }),
			}),
		);
		assert.equal(ownerForceRelease.status, 200);
		assert.equal(isSyncHeld(), false);

		// Verify /api/events SSE stream receives `sync-reloaded` when POST /api/sync/reload runs!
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

	it("keeps schema constants in exact parity, stamps data-format.json on startup when compatible, and blocks writes on incompatible newer schemas", async () => {
		// Single-source-of-truth parity assertions between Electron main and TS core!
		assert.deepEqual(SUPPORTED_DATA_FORMAT, CURRENT_DATA_FORMAT);
		assert.deepEqual([...RESERVED_CORE_PLUGIN_IDS].sort(), [...corePluginIds].sort());

		const root = makeTempDir("lh-sync-schema-");
		try {
			// Compatible empty dataDir -> ensureServerDataFormat stamps data-format.json!
			assert.equal(checkDataFormatCompatibility(root).compatible, true);
			const startupStamp = await ensureServerDataFormat(root);
			assert.equal(startupStamp.compatible, true);
			assert.equal(startupStamp.written, true);
			assert.equal(isSyncHeld(), false);
			assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "data-format.json"), "utf8")), CURRENT_DATA_FORMAT);

			const pureCheck = evaluateDataFormatCompatibility({
				dataFormat: { chat: CURRENT_DATA_FORMAT.chats + 1, graph: 1, settings: 1 },
				graphFormat: { version: CURRENT_DATA_FORMAT.graph + 2 },
			});
			assert.equal(pureCheck.compatible, false);
			assert.equal(pureCheck.incompatible.length, 2);
			assert.deepEqual(mergeDataFormatWithoutDowngrade({ chats: CURRENT_DATA_FORMAT.chats, graph: 1, settings: 1 }), CURRENT_DATA_FORMAT);

			// Write future data-format.json to disk -> ensureServerDataFormat refuses to overwrite AND takes protective hold!
			writeFileEnsure(
				path.join(root, "data-format.json"),
				JSON.stringify({ chats: CURRENT_DATA_FORMAT.chats + 5, graph: 1, settings: 1 }, null, "\t"),
			);
			const incompatibleStartup = await ensureServerDataFormat(root);
			assert.equal(incompatibleStartup.compatible, false);
			assert.equal(incompatibleStartup.written, false);
			assert.equal(isSyncHeld(), true, "incompatible schema at startup must block destructive writes via sync hold");
			const stillFuture = JSON.parse(fs.readFileSync(path.join(root, "data-format.json"), "utf8"));
			assert.equal(stillFuture.chats, CURRENT_DATA_FORMAT.chats + 5);
			resetSyncHoldForTest();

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

	it("validates real discoverEnabledPluginBackends (rejects reserved core IDs, incompatible minAppVersion, and symlinked dist/)", () => {
		const root = makeTempDir("lh-sync-discover-");
		try {
			const pluginsDir = path.join(root, "plugins");
			const outside = path.join(root, "outside.cjs");
			fs.writeFileSync(outside, "exports.beforeLoad = async () => {};", "utf8");

			const writePlugin = (id: string, manifest: Record<string, unknown>, extraSetup?: (distDir: string) => void) => {
				const dist = path.join(pluginsDir, id, "dist");
				fs.mkdirSync(dist, { recursive: true });
				fs.writeFileSync(path.join(dist, "manifest.json"), JSON.stringify(manifest));
				fs.writeFileSync(path.join(dist, "backend.cjs"), "exports.beforeLoad = async () => {};");
				extraSetup?.(dist);
			};

			// 1. Valid plugin
			writePlugin("valid-sync", {
				apiVersion: 1,
				id: "valid-sync",
				name: "Valid Sync",
				version: "0.1.0",
				minAppVersion: "0.9.2",
				backend: "backend.cjs",
			});
			// 2. Reserved core plugin ID ("flashcards")
			writePlugin("flashcards", {
				apiVersion: 1,
				id: "flashcards",
				name: "Spoofed Core",
				version: "0.1.0",
				minAppVersion: "0.9.2",
				backend: "backend.cjs",
			});
			// 3. Incompatible minAppVersion ("9.9.9")
			writePlugin("future-sync", {
				apiVersion: 1,
				id: "future-sync",
				name: "Future Sync",
				version: "0.1.0",
				minAppVersion: "9.9.9",
				backend: "backend.cjs",
			});
			// 4. Symlinked file inside dist/
			writePlugin(
				"symlink-file-sync",
				{
					apiVersion: 1,
					id: "symlink-file-sync",
					name: "Symlink File",
					version: "0.1.0",
					minAppVersion: "0.9.2",
					backend: "backend.cjs",
				},
				(dist) => {
					fs.symlinkSync(outside, path.join(dist, "extra.cjs"));
				},
			);
			// 5. Symlinked dist/ directory
			const symDistPluginRoot = path.join(pluginsDir, "symlink-dist-sync");
			const realExternalDist = path.join(root, "external-dist");
			fs.mkdirSync(symDistPluginRoot, { recursive: true });
			fs.mkdirSync(realExternalDist, { recursive: true });
			fs.writeFileSync(
				path.join(realExternalDist, "manifest.json"),
				JSON.stringify({ apiVersion: 1, id: "symlink-dist-sync", name: "Symlink Dist", version: "0.1.0", minAppVersion: "0.9.2", backend: "backend.cjs" }),
			);
			fs.writeFileSync(path.join(realExternalDist, "backend.cjs"), "exports.beforeLoad = async () => {};");
			fs.symlinkSync(realExternalDist, path.join(symDistPluginRoot, "dist"));

			fs.writeFileSync(
				path.join(root, "plugins-state.json"),
				JSON.stringify({
					version: 1,
					communityEnabled: true,
					enabled: {
						"valid-sync": true,
						flashcards: true,
						"future-sync": true,
						"symlink-file-sync": true,
						"symlink-dist-sync": true,
					},
				}),
			);

			const discovered = discoverEnabledPluginBackends(root, fs, { appVersion: "0.9.2" }) as Array<{ id: string }>;
			assert.deepEqual(discovered.map((p) => p.id), ["valid-sync"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wires real attachSyncSecretsChild <-> src/server/sync-hold.ts IPC roundtrip, rejects Linux basic_text, and denies sync-secrets.json in fs-shared.ts", async () => {
		const root = makeTempDir("lh-sync-secrets-ipc-");
		const origDesktopServer = process.env.LH_DESKTOP_SERVER;
		const origDesktopSecret = process.env.LH_DESKTOP_API_SECRET;
		const origConnectedDesc = Object.getOwnPropertyDescriptor(process, "connected");
		const origSendDesc = Object.getOwnPropertyDescriptor(process, "send");
		try {
			const userData = path.join(root, "userData");
			const secretFile = path.join(userData, "sync-secrets.json");
			fs.mkdirSync(userData, { recursive: true });

			const mockSafeStorage = {
				isEncryptionAvailable: () => true,
				getSelectedStorageBackend: () => "gnome_libsecret",
				encryptString: (plain: string) => Buffer.from(`ENC::${Buffer.from(plain, "utf8").toString("hex")}`, "utf8"),
				decryptString: (buf: Buffer) => {
					const s = buf.toString("utf8");
					assert.ok(s.startsWith("ENC::"));
					return Buffer.from(s.slice(5), "hex").toString("utf8");
				},
			};
			const store = createSyncSecretsStore({ file: secretFile, safeStorage: mockSafeStorage, platform: "linux" });
			assert.equal(store.isAvailable(), true);

			// Linux Chromium basic_text fallback MUST be rejected!
			const basicTextStore = createSyncSecretsStore({
				file: path.join(userData, "basic-text.json"),
				platform: "linux",
				safeStorage: {
					...mockSafeStorage,
					getSelectedStorageBackend: () => "basic_text",
				},
			});
			assert.equal(basicTextStore.isAvailable(), false);
			assert.throws(() => basicTextStore.set("k", "v"), /safeStorage/i);

			// fs-shared.ts protects sync-secrets.json and atomic temp files!
			const fakeAuthFile = path.join(userData, "auth.json");
			assert.equal(isSensitivePath(secretFile, root, fakeAuthFile), true);
			assert.equal(
				isSensitivePath(path.join(userData, "sync-secrets.json.550e8400-e29b-41d4-a716-446655440000.tmp"), root, fakeAuthFile),
				true,
			);

			// Real bidirectional IPC roundtrip: src/server/sync-hold.ts defaultDesktopSecretAdapter <-> electron/sync-secrets.cjs attachSyncSecretsChild!
			const fakeChild = new EventEmitter() as EventEmitter & { connected: boolean; send: (msg: unknown, cb?: (err?: Error | null) => void) => void };
			fakeChild.connected = true;
			fakeChild.send = (msg: unknown, cb?: (err?: Error | null) => void) => {
				queueMicrotask(() => {
					(process as unknown as EventEmitter).emit("message", msg);
					cb?.(null);
				});
			};
			const bridge = attachSyncSecretsChild(fakeChild, store);

			process.env.LH_DESKTOP_SERVER = "1";
			process.env.LH_DESKTOP_API_SECRET = "a".repeat(64);
			Object.defineProperty(process, "connected", { value: true, configurable: true, writable: true });
			Object.defineProperty(process, "send", {
				value: (msg: unknown, cb?: (err?: Error | null) => void) => {
					queueMicrotask(() => {
						fakeChild.emit("message", msg);
						cb?.(null);
					});
					return true;
				},
				configurable: true,
				writable: true,
			});

			try {
				const adapter = getSyncSecretAdapter();
				await adapter.set("github-sync:oauth-token", "gho_real_ipc_roundtrip");
				assert.equal(await adapter.has("github-sync:oauth-token"), true);
				assert.equal(await adapter.get("github-sync:oauth-token"), "gho_real_ipc_roundtrip");

				// Verify ciphertext-only 0600 file on disk!
				const rawDisk = fs.readFileSync(secretFile, "utf8");
				assert.equal(rawDisk.includes("gho_real_ipc_roundtrip"), false);
				if (process.platform !== "win32") {
					assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
				}

				assert.equal(await adapter.delete("github-sync:oauth-token"), true);
				assert.equal(await adapter.has("github-sync:oauth-token"), false);
				assert.equal(await adapter.get("github-sync:oauth-token"), null);
			} finally {
				bridge.dispose();
			}
		} finally {
			if (origDesktopServer === undefined) delete process.env.LH_DESKTOP_SERVER;
			else process.env.LH_DESKTOP_SERVER = origDesktopServer;
			if (origDesktopSecret === undefined) delete process.env.LH_DESKTOP_API_SECRET;
			else process.env.LH_DESKTOP_API_SECRET = origDesktopSecret;
			if (origConnectedDesc) Object.defineProperty(process, "connected", origConnectedDesc);
			else delete (process as unknown as Record<string, unknown>).connected;
			if (origSendDesc) Object.defineProperty(process, "send", origSendDesc);
			else delete (process as unknown as Record<string, unknown>).send;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wires real before-quit child IPC -> createPluginHost.runBeforeQuit, bounded pre-boot grace, single lh:sync:reloaded emission, and GitHub-only openExternalAuth", async () => {
		assert.equal(DEFAULT_QUIT_TIMEOUT_MS, 5_000);
		assert.equal(DEFAULT_PRE_BOOT_TIMEOUT_MS, 8_000);

		const root = makeTempDir("lh-sync-ipc-quit-");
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
				let quitHeldHost = false;
				exports.activate = (ctx) => {
					ctx.handle("quitHeldHost", () => quitHeldHost);
				};
				exports.beforeQuit = async (ctx) => {
					const hold = await ctx.host.acquireHold({ reason: "quit-push", waitMs: 100 });
					if (hold.ok) {
						quitHeldHost = true;
						hold.release();
					}
				};
				`,
			);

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

				// Wire real Electron lifecycle child IPC to host.runBeforeQuit!
				const lifecycle = createSyncLifecycle({ dataDir: root, quitTimeoutMs: 1000 });
				const fakeChild = new EventEmitter() as EventEmitter & { connected: boolean; send: (msg: Record<string, unknown>, cb?: (err?: Error | null) => void) => void };
				fakeChild.connected = true;
				fakeChild.send = (msg: Record<string, unknown>, cb?: (err?: Error | null) => void) => {
					cb?.(null);
					if (msg.channel === SYNC_LIFECYCLE_IPC_CHANNEL && msg.op === "before-quit") {
						const controller = new AbortController();
						void host.runBeforeQuit(controller.signal).finally(() => {
							fakeChild.emit("message", { channel: SYNC_LIFECYCLE_IPC_CHANNEL, op: "before-quit-done" });
						});
					}
				};
				const reloadsReceived: unknown[] = [];
				const attached = lifecycle.attachChild(fakeChild, {
					onReloaded: (info: unknown) => reloadsReceived.push(info),
				});

				// Single reload notification via child IPC (not duplicated by reloadAfterPull).
				fakeChild.emit("message", { channel: SYNC_LIFECYCLE_IPC_CHANNEL, op: "reloaded", timestamp: "2026-12-17T00:00:00Z", reason: "pull" });
				assert.equal(reloadsReceived.length, 1);

				let prevented = false;
				let killed = false;
				let quitCalled = false;
				const outcome = await lifecycle.handleBeforeQuit(
					{ preventDefault: () => { prevented = true; } },
					{
						timeoutMs: 1000,
						killServer: () => { killed = true; },
						quit: () => { quitCalled = true; },
					},
				);
				assert.equal(prevented, true);
				assert.equal(outcome.timedOut, false);
				assert.equal(killed, true);
				assert.equal(quitCalled, true);
				assert.equal(await host.call("sync-test", "quitHeldHost"), true);
				assert.equal(isSyncHeld(), false, "hold acquired in beforeQuit must be released cleanly");
				attached.dispose();
			} finally {
				await host.dispose();
			}

			// Verify pre-boot timeout aborts signal AND waits bounded grace for cooperative settlement!
			let hookSettled = false;
			const preBootGrace = await runPreBootPull({
				dataDir: root,
				timeoutMs: 50,
				abortGraceMs: 200,
				runner: ({ signal }: { signal: AbortSignal }) =>
					new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => {
							setTimeout(() => {
								hookSettled = true;
								resolve();
							}, 15);
						}, { once: true });
					}),
			});
			assert.equal(preBootGrace.timedOut, true);
			assert.equal(preBootGrace.settledAfterAbort, true);
			assert.equal(hookSettled, true);

			// Verify electron/main.cjs restricts lh:sync:open-external-auth strictly to https://github.com/login/...
			const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
			const mainSource = fs.readFileSync(mainFile, "utf8");
			const mainRequire = createRequire(mainFile);
			const invokes = new Map<string, (event: unknown, arg?: unknown) => Promise<unknown>>();
			const openedExternal: string[] = [];
			const origin = "http://127.0.0.1:9000";
			const windows: Array<{ webContents: { on(): void; setWindowOpenHandler(): void; mainFrame: { url: string } }; loadURL(): void; once(): void; isDestroyed(): boolean }> = [];
			class FakeWindow {
				static getAllWindows() { return windows; }
				static fromWebContents(sender: unknown) { return windows.find((w) => w.webContents === sender); }
				webContents = { on() {}, setWindowOpenHandler() {}, mainFrame: { url: origin } };
				constructor() { windows.push(this); }
				loadURL() {}
				once() {}
				isDestroyed() { return false; }
			}
			const vmCtx = {
				require: (id: string) => {
					if (id === "electron") {
						return {
							app: { setName() {}, getPath: () => root, setPath() {}, requestSingleInstanceLock: () => false, quit() {}, on() {}, once() {}, removeListener() {}, whenReady: async () => {} },
							BrowserWindow: FakeWindow,
							nativeTheme: { themeSource: "system" },
							Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
							shell: { openExternal: async (target: string) => { openedExternal.push(target); } },
							ipcMain: { handle: (ch: string, fn: (event: unknown, arg?: unknown) => Promise<unknown>) => invokes.set(ch, fn), on() {} },
							session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
						};
					}
					if (id === "./dev-server-readiness.cjs") return { waitForDevServer: async () => {} };
					return mainRequire(id);
				},
				process: { platform: "linux", argv: [], env: { LH_DEV_URL: origin, LH_DATA_DIR: root }, on() {} },
				AbortController,
				URL,
				__dirname: path.dirname(mainFile),
			};
			runInNewContext(mainSource, vmCtx, { filename: mainFile });
			await runInNewContext("main()", vmCtx);

			// Trimmed IPC: secret-set/has/delete and trigger-reload MUST NOT exist on ipcMain!
			assert.equal(invokes.has("lh:sync:secret-set"), false);
			assert.equal(invokes.has("lh:sync:secret-has"), false);
			assert.equal(invokes.has("lh:sync:secret-delete"), false);
			assert.equal(invokes.has("lh:sync:trigger-reload"), false);

			const openAuth = invokes.get("lh:sync:open-external-auth")!;
			const trusted = { sender: windows[0]!.webContents, senderFrame: windows[0]!.webContents.mainFrame };
			await openAuth(trusted, "https://github.com/login/device");
			assert.deepEqual(openedExternal, ["https://github.com/login/device"]);
			await assert.rejects(openAuth(trusted, "https://evil.example/login/device"), /github\.com\/login/i);
			await assert.rejects(openAuth(trusted, "http://github.com/login/device"), /github\.com\/login/i);
			await assert.rejects(openAuth(trusted, "https://github.com/settings/tokens"), /github\.com\/login/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wires real beginWork / hold behavior across side-chat, extraction, plugin-workers, plugin-agents, plugin-inference, and job runner", async () => {
		const root = makeTempDir("lh-sync-work-wiring-");
		try {
			// 1. side-chat: refuses with 503 BEFORE updateSideChats writes; when unheld, acquires beginWork("side-chat") BEFORE updateSideChats!
			const baseChat: ChatRecord = {
				id: "chat_side_1",
				title: "Side Test",
				createdAt: "2026-12-17T00:00:00.000Z",
				updatedAt: "2026-12-17T00:00:00.000Z",
				version: 2,
				messages: [
					{ id: "m_u1", role: "user", content: "Teach me", timestamp: 1 },
					{ id: "m_a1", role: "assistant", api: "fixture" as never, provider: "fixture", model: "fixture-model", timestamp: 2, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", content: [{ type: "text", text: "Explanation segment." }] },
				],
				sideChats: [],
			};
			let chatState: ChatRecord = structuredClone(baseChat);
			let sideWrites = 0;
			let sawSideWorkDuringWrite = false;
			const fakeChatStore = {
				getChat: (id: string) => (id === chatState.id ? chatState : null),
				updateSideChats: (id: string, fn: (threads: NonNullable<ChatRecord["sideChats"]>) => NonNullable<ChatRecord["sideChats"]>) => {
					if (id !== chatState.id) return null;
					sideWrites++;
					if (getActiveSyncWork().some((w) => w.kind === "side-chat")) sawSideWorkDuringWrite = true;
					chatState = { ...chatState, sideChats: fn(chatState.sideChats ?? []) };
					return chatState;
				},
				appendTurnUsage: () => {},
				appendExtractionUsage: () => {},
			} as unknown as ChatStore;

			const sideSvc = createSideChatService({
				chatStore: fakeChatStore,
				engineFor: async () => makeScriptedEngine(() => makeFakeAssistantMessage([{ type: "text", text: "Side answer." }])),
				instructions: () => "Be concise.",
			});

			const hold1 = await acquireSyncHold({ reason: "Sync pull", owner: "test", waitMs: 50 });
			assert.equal(hold1.ok, true);
			const heldSideRes = await sideSvc.ask(baseChat.id, {
				anchor: { messageId: "m_a1", partId: "m_a1-t0", blockIndex: 0, blockText: "Explanation segment." },
				text: "Clarify?",
				quotes: [],
			});
			assert.equal(heldSideRes.status, 503);
			assert.equal(sideWrites, 0, "side-chat must not write to disk during sync hold");
			if (hold1.ok) hold1.release();

			const okSideRes = await sideSvc.ask(baseChat.id, {
				anchor: { messageId: "m_a1", partId: "m_a1-t0", blockIndex: 0, blockText: "Explanation segment." },
				text: "Clarify?",
				quotes: [],
			});
			assert.equal(okSideRes.status, 200);
			const threadId = chatState.sideChats?.[0]?.id;
			assert.ok(threadId);
			await sideSvc.settled(baseChat.id, threadId!);
			assert.equal(sawSideWorkDuringWrite, true, "beginWork('side-chat') must be active before updateSideChats writes");
			assert.equal(getActiveSyncWork().length, 0);

			// 2. extraction: importNotes acquires beginWork("extraction") BEFORE onAdmitted & upsertSource, and multi-batch chat extraction holds ONE continuous lease!
			let admittedSawWork = false;
			let upsertSawWork = false;
			let upsertCalls = 0;
			const fakeGraphStore = {
				readNodes: () => [],
				readChains: () => [],
				readCheckpoints: () => [],
				readCoverage: () => [],
				readSources: () => [],
				readPositions: () => ({}),
				writePositions: () => {},
				appendNode: () => {},
				appendChain: () => {},
				appendCheckpoint: () => {},
				appendCoverage: () => {},
				appendSourceUsage: () => {},
				upsertSource: () => {
					upsertCalls++;
					if (getActiveSyncWork().some((w) => w.kind === "extraction")) upsertSawWork = true;
				},
			} as unknown as GraphStore;

			const multiBatchChat: ChatRecord = {
				...baseChat,
				id: "chat_extract_1",
				messages: [
					{ id: "m_t1", role: "assistant", api: "fixture" as never, provider: "fixture", model: "fixture-model", timestamp: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", content: [{ type: "text", text: "A".repeat(400) }] },
					{ id: "m_t2", role: "assistant", api: "fixture" as never, provider: "fixture", model: "fixture-model", timestamp: 2, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", content: [{ type: "text", text: "B".repeat(400) }] },
				],
			};
			const extractChatStore = {
				...fakeChatStore,
				getChat: (id: string) => (id === multiBatchChat.id ? multiBatchChat : null),
			} as unknown as ChatStore;

			let observedActiveBetweenBatches = true;
			let extractorCalls = 0;
			const pipeline = createExtractionPipeline({
				chatStore: extractChatStore,
				graphStore: fakeGraphStore,
				getChunkTokens: () => 50, // forces 2 batches!
				extractor: makeScriptedEngine(() => {
					extractorCalls++;
					if (!getActiveSyncWork().some((w) => w.kind === "extraction")) observedActiveBetweenBatches = false;
					return makeFakeAssistantMessage(
						[{ type: "toolCall", id: `tc_ext_${extractorCalls}`, name: "submit_findings", arguments: { propositions: [], chains: [] } }],
						"toolUse",
					);
				}),
				auditor: makeScriptedEngine(() =>
					makeFakeAssistantMessage(
						[{ type: "toolCall", id: `tc_aud_${extractorCalls}`, name: "submit_review", arguments: { links: [] } }],
						"toolUse",
					),
				),
			});

			// importNotes refused during hold before any writes!
			const hold2 = await acquireSyncHold({ reason: "Sync pull", owner: "test", waitMs: 50 });
			assert.equal(hold2.ok, true);
			await assert.rejects(
				pipeline.importNotes({ filePath: "/tmp/notes.md", text: "Idea 1" }, () => { upsertCalls += 99; }),
				(err: unknown) => err instanceof NotesImportError && err.outcome === "busy",
			);
			assert.equal(upsertCalls, 0);
			if (hold2.ok) hold2.release();

			// importNotes when unheld holds beginWork("extraction") during onAdmitted AND upsertSource!
			await pipeline.importNotes({ filePath: "/tmp/notes.md", text: "Idea 1" }, () => {
				admittedSawWork = getActiveSyncWork().some((w) => w.kind === "extraction");
			});
			assert.equal(admittedSawWork, true, "importNotes must hold beginWork('extraction') before onAdmitted()");
			assert.equal(upsertSawWork, true, "importNotes must hold beginWork('extraction') before graphStore.upsertSource()");
			assert.equal(getActiveSyncWork().length, 0);

			// Multi-batch chat extraction holds ONE continuous lease without dropping to 0 between batches!
			let idleFiredBetweenBatches = false;
			const offExtractIdle = onSyncIdle(() => { idleFiredBetweenBatches = true; }, { debounceMs: 0 });
			extractorCalls = 0;
			const started = await pipeline.startExtraction(multiBatchChat.id);
			assert.equal(started.status, "started");
			if (started.status === "started") await started.done;
			offExtractIdle();
			assert.equal(extractorCalls, 2);
			assert.equal(observedActiveBetweenBatches, true);
			assert.equal(idleFiredBetweenBatches, false, "continuous extraction lease must not release between batches");
			assert.equal(getActiveSyncWork().length, 0);

			// 3. plugin-workers: defers execution during sync hold WITHOUT marking task failed or writing to disk, then succeeds once hold releases!
			const taskStoreDir = path.join(root, "worker-tasks");
			const baseTaskStore = createPluginTaskRecordStore(taskStoreDir);
			let writesDuringHold = 0;
			const trackedTaskStore = {
				...baseTaskStore,
				save(record: Parameters<typeof baseTaskStore.save>[0]) {
					if (isSyncHeld()) writesDuringHold++;
					baseTaskStore.save(record);
				},
			};
			const workerSvc = createPluginWorkerService({
				store: trackedTaskStore,
				engineFor: () =>
					makeScriptedEngine(() =>
						makeFakeAssistantMessage(
							[{ type: "toolCall", id: "tc_w1", name: "submit_result", arguments: { result: { answer: "ok" } } }],
							"toolUse",
						),
					),
			});
			workerSvc.register({
				id: "test-worker",
				instructions: "Submit ok.",
				resultSchema: Type.Object({ answer: Type.String() }, { additionalProperties: false }),
			});
			const queued = workerSvc.start("test-worker", {
				requestId: "req_defer_1",
				input: {},
				prompt: "Run",
				model: { provider: "fixture", id: "fixture-model" },
				purpose: "background",
			});
			// Immediately grab sync hold BEFORE the queued microtask execute() runs!
			const hold3 = await acquireSyncHold({ reason: "Sync pull", owner: "test", waitMs: 50 });
			assert.equal(hold3.ok, true);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(writesDuringHold, 0, "plugin-workers must NOT write failure to disk during sync hold");
			assert.equal(workerSvc.get(queued.id).status, "queued", "deferred worker task must stay queued during hold");
			if (hold3.ok) hold3.release();
			const workerOutcome = await workerSvc.wait(queued.id);
			assert.equal(workerOutcome.status, "succeeded");
			// Wait for execute()'s post-submit_result finally block to release the work lease.
			const postWorkerHold = await acquireSyncHold({ reason: "post-worker-check", owner: "test", waitMs: 200 });
			assert.equal(postWorkerHold.ok, true);
			if (postWorkerHold.ok) postWorkerHold.release();
			assert.equal(getActiveSyncWork().length, 0);
			await workerSvc.dispose();

			// 4. plugin-agents: refuses during hold and tracks beginWork("plugin-agent") during run!
			let agentSawWork = false;
			const agentSvc = createPluginAgentService({
				store: createPluginAgentRecordStore(path.join(root, "agent-records")),
				engineFor: () => {
					agentSawWork = getActiveSyncWork().some((w) => w.kind === "plugin-agent");
					return makeScriptedEngine(() => makeFakeAssistantMessage([{ type: "text", text: "Agent done." }]));
				},
			});
			agentSvc.register({
				id: "test-agent",
				instructions: "Respond.",
				model: { provider: "fixture", id: "fixture-model" },
			});
			const hold4 = await acquireSyncHold({ reason: "Sync pull", owner: "test", waitMs: 50 });
			assert.equal(hold4.ok, true);
			assert.throws(() => agentSvc.create("test-agent"), (err: unknown) => isSyncHoldError(err));
			if (hold4.ok) hold4.release();
			const agentSession = agentSvc.create("test-agent");
			await agentSvc.send(agentSession.id, "Hello", { requestId: "req_a1", purpose: "user" });
			// Wait for async agent launch to settle.
			await new Promise<void>((resolve) => {
				const off = agentSvc.subscribe(agentSession.id, (snap) => {
					if (snap.status !== "running") { off(); resolve(); }
				});
			});
			assert.equal(agentSawWork, true, "plugin-agents must hold beginWork('plugin-agent') while running");
			assert.equal(getActiveSyncWork().length, 0);
			await agentSvc.dispose();

			// 5. plugin-inference: refuses during hold and tracks beginWork("plugin-inference") during stream/complete!
			const infSpec: PluginModelSpec = { provider: "fixture", id: "fixture-model", thinkingLevel: "off" };
			const infCatalog: ModelCatalogResponse = {
				models: [{ provider: "fixture", id: "fixture-model", name: "Fixture", reasoning: false, input: ["text"], supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
				providers: [{ id: "fixture", envVar: "FIXTURE_KEY", keyPresent: true }],
				defaults: { model: infSpec },
				rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
				slots: { strong: { model: infSpec }, cheap: null, vision: null },
			};
			let infSawWork = false;
			const infAbort = new AbortController();
			const infAdapter = createPluginInference(
				{ signal: infAbort.signal, dataDirectory: path.join(root, "inf-data") },
				{
					catalog: () => infCatalog,
					providerKeyPresent: () => true,
					engineForSpec: () => {
						infSawWork = getActiveSyncWork().some((w) => w.kind === "plugin-inference");
						return makeScriptedEngine(() => makeFakeAssistantMessage([{ type: "text", text: "Inferred." }]));
					},
				},
			);
			const hold5 = await acquireSyncHold({ reason: "Sync pull", owner: "test", waitMs: 50 });
			assert.equal(hold5.ok, true);
			await assert.rejects(
				infAdapter.inference.complete({ model: infSpec, purpose: "background", context: { systemPrompt: "S", messages: [{ role: "user", content: "U", timestamp: 1 }] } }),
				(err: unknown) => isSyncHoldError(err),
			);
			if (hold5.ok) hold5.release();
			const infMsg = await infAdapter.inference.complete({ model: infSpec, purpose: "background", context: { systemPrompt: "S", messages: [{ role: "user", content: "U", timestamp: 1 }] } });
			assert.equal(infMsg.stopReason, "stop");
			assert.equal(infSawWork, true, "plugin-inference must hold beginWork('plugin-inference') while running");
			assert.equal(getActiveSyncWork().length, 0);
			infAbort.abort();

			// 6. runner: waits for active sync hold release instead of silently dropping the persisted job!
			let storedJob: JobRecord = {
				id: "job_retry_1",
				chatId: baseChat.id,
				toolCallId: "tc_job_1",
				kind: "research",
				status: "running",
				activity: "starting",
				input: { question: "What is convexity?" },
				createdAt: "2026-12-17T00:00:00.000Z",
				updatedAt: "2026-12-17T00:00:00.000Z",
			};
			let jobWritesDuringHold = 0;
			let jobDelivered = false;
			const fakeJobStore = {
				getJob: (id: string) => (id === storedJob.id ? storedJob : null),
				updateJob: (id: string, patch: Partial<JobRecord>) => {
					if (id !== storedJob.id) return null;
					if (isSyncHeld()) jobWritesDuringHold++;
					storedJob = { ...storedJob, ...patch };
					return storedJob;
				},
				listJobs: () => [storedJob],
				createJob: () => storedJob,
			} as unknown as JobStore;
			const jobRunner = createJobRunner({
				chatStore: fakeChatStore,
				jobStore: fakeJobStore,
				deliver: async () => { jobDelivered = true; },
				engineFor: () => makeScriptedEngine(() => makeFakeAssistantMessage([{ type: "text", text: "Convexity measures curvature." }])),
			});

			const hold6 = await acquireSyncHold({ reason: "Sync pull", owner: "test", waitMs: 50 });
			assert.equal(hold6.ok, true);
			const jobPromise = jobRunner.runJob(storedJob.id);
			await new Promise((r) => setTimeout(r, 30));
			assert.equal(jobWritesDuringHold, 0, "job runner must not write during active sync hold");
			assert.equal(storedJob.status, "running");
			if (hold6.ok) hold6.release();
			await jobPromise;
			assert.equal(storedJob.status, "done", "job runner must retry and complete after hold releases (never silently drop)");
			assert.equal(jobDelivered, true);
			assert.equal(getActiveSyncWork().length, 0);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("releases beginWork on stale TurnPreparation early-return, survives killServer throw in handleBeforeQuit, re-defers plugin-worker timeout across queued holds, and retries fast-released sync_hold 503s in jobs.ts", async () => {
		const root = makeTempDir("lh-sync-pass2-regressions-");
		const origChatStore = stores.chatStore;
		const origSettingsStore = stores.settingsStore;
		const origOpenRouterKey = process.env.OPENROUTER_API_KEY;
		const globalPlugins = globalThis as typeof globalThis & { __lhPlugins?: unknown };
		const prevPlugins = globalPlugins.__lhPlugins;
		try {
			// 1. handleBeforeQuit: a throw from killServer MUST NEVER prevent quit()!
			let quitCalledAfterThrow = false;
			const lifecycle = createSyncLifecycle({ dataDir: root, quitTimeoutMs: 500 });
			const quitOutcome = await lifecycle.handleBeforeQuit(
				{ preventDefault() {} },
				{
					timeoutMs: 500,
					runPush: async () => {},
					killServer: () => { throw new Error("killServer exploded"); },
					quit: () => { quitCalledAfterThrow = true; },
				},
			);
			assert.equal(quitOutcome.timedOut, false);
			assert.equal(quitCalledAfterThrow, true, "quit() MUST still run when killServer() throws");

			// 2. chat-handler: stale TurnPreparation early-return in BOTH onFinish and onSettleFailure MUST call releaseWork()!
			let gradeCalls = 0;
			const questionDef = preparePluginQuestionType({
				id: "sync-prep-q",
				label: "Sync Prep Question",
				contractVersion: 1,
				showThinking: false,
				questionSchema: Type.Object({ prompt: Type.String() }),
				answerSchema: Type.String(),
				probe: { toolName: "plugin_sync_prep_q", description: "Pose question" },
				gradeAnswer: async () => {
					gradeCalls++;
					return { outcome: "correct", summary: "Graded" };
				},
			});
			const questionContrib = {
				pluginId: "fixture-sync-prep",
				definition: questionDef,
				variant: "probe" as const,
				signal: new AbortController().signal,
				requireActive() {},
			};
			// Pose one real plugin question to obtain canonical annotated messages.
			const poseFaux = createFauxCore({});
			poseFaux.setResponses([
				fauxAssistantMessage([fauxToolCall("plugin_sync_prep_q", { question: "Q?", payload: { prompt: "P" } }, { id: "call_prep_1" })], { stopReason: "toolUse" }),
			]);
			const poseAgent = createProberAgent({ chatId: "pose_tmp" } as never, {
				chatId: "pose_tmp",
				messages: [newUserMessage("Start")],
				engine: { model: poseFaux.getModel(), streamFn: poseFaux.streamSimple },
				pluginContributions: () => ({ instructions: [], tools: [], questionTypes: [questionContrib] }),
			});
			let canonicalPose: LhMessage[] = [];
			const poseHandle = runPiTurn({ agent: poseAgent, onFinish(msgs) { canonicalPose = msgs as LhMessage[]; } });
			await new Response(poseHandle.subscribe()).text();
			const snapshot = pendingPluginQuestionOf(canonicalPose)!;
			assert.ok(snapshot);
			assert.equal(snapshot.requiresGrading, true, "test question must trigger TurnPreparation grading");

			const memChats = new Map<string, ChatRecord>();
			let throwOnSecondSave = false;
			let saveCount = 0;
			let onSaveThrowHook: (() => void) | null = null;
			stores.chatStore = {
				...origChatStore,
				getChat: (id: string) => {
					const found = memChats.get(id);
					return found ? structuredClone(found) : null;
				},
				saveMessages: (id: string, messages: LhMessage[]) => {
					saveCount++;
					if (throwOnSecondSave && saveCount >= 2) {
						onSaveThrowHook?.();
						throw new Error("simulated persist failure");
					}
					const existing = memChats.get(id);
					if (!existing) return null;
					const updated = { ...existing, messages: structuredClone(messages), updatedAt: new Date().toISOString() };
					memChats.set(id, updated);
					return structuredClone(updated);
				},
				appendTurnUsage: () => {},
				saveSettings: (id: string, patch: ChatRecord["settings"]) => {
					const existing = memChats.get(id);
					if (!existing) return null;
					const updated = { ...existing, settings: { ...existing.settings, ...patch } };
					memChats.set(id, updated);
					return structuredClone(updated);
				},
			} as unknown as ChatStore;
			stores.settingsStore = {
				...origSettingsStore,
				readSettings: () => ({ version: 1, graph: { enabled: false }, models: { strong: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } } } }),
			} as unknown as typeof origSettingsStore;
			process.env.OPENROUTER_API_KEY = "isolated-test-fixture-only";
			globalPlugins.__lhPlugins = {
				host: {
					resolveQuestionType: () => ({ status: "available", definition: questionDef, signal: questionContrib.signal, requireActive() {} }),
					getAgentContributions: () => ({ instructions: [], tools: [], questionTypes: [questionContrib], problemTypes: [] }),
				},
				ready: Promise.resolve(),
			};

			// 2a. Stale TurnPreparation when onFinish fires!
			const staleFinishChatId = "chat_stale_finish";
			memChats.set(staleFinishChatId, {
				id: staleFinishChatId,
				title: "Stale Finish",
				createdAt: "2026-12-17T00:00:00.000Z",
				updatedAt: "2026-12-17T00:00:00.000Z",
				version: 2,
				messages: structuredClone(canonicalPose),
				settings: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } },
			});
			let releaseStreamA!: () => void;
			const gateStreamA = new Promise<void>((r) => { releaseStreamA = r; });
			const resA = await handleChatInput(
				staleFinishChatId,
				{ type: "plugin-question-answer", questionId: snapshot.questionId, occurrence: snapshot.occurrence, answer: "42" },
				(opts) =>
					createTeacherAgent(undefined, {
						...opts,
						engine: makeScriptedEngine(async () => {
							await gateStreamA;
							return makeFakeAssistantMessage([{ type: "text", text: "Finished after supersede." }]);
						}),
					}),
			);
			assert.equal(resA.status, 200);
			assert.equal(gradeCalls, 1, "async grader must run so TurnPreparation is active");
			assert.ok(getActiveSyncWork().some((w) => w.kind === "turn" && w.id === staleFinishChatId));
			const liveHandleA = runningTurn(staleFinishChatId);
			// Invalidate preparation BEFORE stream finishes so preparation.isCurrent() === false in onFinish!
			endTurn(staleFinishChatId);
			unregisterTurn(staleFinishChatId);
			releaseStreamA();
			if (liveHandleA) await new Response(liveHandleA.subscribe()).text();
			assert.equal(getActiveSyncWork().length, 0, "stale TurnPreparation early-return in onFinish MUST call releaseWork()");
			const postStaleHoldA = await acquireSyncHold({ reason: "verify-no-leak-a", owner: "test", waitMs: 50 });
			assert.equal(postStaleHoldA.ok, true);
			if (postStaleHoldA.ok) postStaleHoldA.release();

			// 2b. Stale TurnPreparation when onSettleFailure fires!
			const staleFailChatId = "chat_stale_settle_fail";
			memChats.set(staleFailChatId, {
				id: staleFailChatId,
				title: "Stale Settle Failure",
				createdAt: "2026-12-17T00:00:00.000Z",
				updatedAt: "2026-12-17T00:00:00.000Z",
				version: 2,
				messages: structuredClone(canonicalPose),
				settings: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } },
			});
			saveCount = 0;
			throwOnSecondSave = true;
			onSaveThrowHook = () => {
				endTurn(staleFailChatId);
				unregisterTurn(staleFailChatId);
			};
			const resB = await handleChatInput(
				staleFailChatId,
				{ type: "plugin-question-answer", questionId: snapshot.questionId, occurrence: snapshot.occurrence, answer: "42" },
				(opts) =>
					createTeacherAgent(undefined, {
						...opts,
						engine: makeScriptedEngine(() => makeFakeAssistantMessage([{ type: "text", text: "Will throw on persist." }])),
					}),
			);
			assert.equal(resB.status, 200);
			assert.equal(gradeCalls, 2, "async grader must run for onSettleFailure case too");
			const liveHandleB = runningTurn(staleFailChatId);
			if (liveHandleB) await new Response(liveHandleB.subscribe()).text();
			throwOnSecondSave = false;
			onSaveThrowHook = null;
			assert.equal(getActiveSyncWork().length, 0, "stale TurnPreparation early-return in onSettleFailure MUST call releaseWork()");

			// 3. plugin-workers: deferred timeout callback MUST re-check isSyncHeld() across a queued second hold!
			const taskStoreDir = path.join(root, "worker-timeout-holds");
			const baseTaskStore = createPluginTaskRecordStore(taskStoreDir);
			let timeoutWritesDuringHold = 0;
			const trackedStore = {
				...baseTaskStore,
				save(record: Parameters<typeof baseTaskStore.save>[0]) {
					if (isSyncHeld()) timeoutWritesDuringHold++;
					baseTaskStore.save(record);
				},
			};
			const workerSvc = createPluginWorkerService({
				store: trackedStore,
				engineFor: () =>
					makeScriptedEngine(() =>
						makeFakeAssistantMessage([{ type: "toolCall", id: "tc_never", name: "submit_result", arguments: { result: { ok: true } } }], "toolUse"),
					),
			});
			workerSvc.register({
				id: "timeout-worker",
				instructions: "Run",
				resultSchema: Type.Object({ ok: Type.Boolean() }, { additionalProperties: false }),
			});
			const queuedTask = workerSvc.start("timeout-worker", {
				requestId: "req_timeout_queued_hold",
				input: {},
				prompt: "Timeout across holds",
				model: { provider: "fixture", id: "fixture-model" },
				purpose: "background",
				timeoutMs: 25,
			});
			const holdFirst = await acquireSyncHold({ reason: "First hold", owner: "sync1", waitMs: 50 });
			assert.equal(holdFirst.ok, true);
			// Queue second hold BEFORE first hold releases (so notifyDrainWaiters claims holdSecond synchronously before holdReleaseListeners run!).
			const holdSecondPromise = acquireSyncHold({ reason: "Second hold", owner: "sync2", waitMs: 500 });
			await new Promise((r) => setTimeout(r, 45));
			assert.equal(timeoutWritesDuringHold, 0, "timeout must defer during first hold");
			assert.equal(workerSvc.get(queuedTask.id).status, "queued");
			if (holdFirst.ok) holdFirst.release();
			const holdSecond = await holdSecondPromise;
			assert.equal(holdSecond.ok, true);
			await new Promise((r) => setTimeout(r, 30));
			assert.equal(timeoutWritesDuringHold, 0, "deferred timeout callback MUST re-defer while queued second hold is active");
			assert.equal(workerSvc.get(queuedTask.id).status, "queued");
			if (holdSecond.ok) holdSecond.release();
			const timedOutOutcome = await workerSvc.wait(queuedTask.id);
			assert.equal(timedOutOutcome.status, "failed");
			if (timedOutOutcome.status === "failed") {
				assert.equal(timedOutOutcome.error.code, "timeout");
			}
			assert.equal(timeoutWritesDuringHold, 0, "zero writes may occur while any hold is active");
			await workerSvc.dispose();

			// 4. jobs.ts: fast hold release race (503 code:"sync_hold" retries cleanly even when isSyncHeld() is already false!)
			const wakeChatId = "chat_fast_hold_race";
			memChats.set(wakeChatId, {
				id: wakeChatId,
				title: "Fast Hold Race",
				createdAt: "2026-12-17T00:00:00.000Z",
				updatedAt: "2026-12-17T00:00:00.000Z",
				version: 2,
				messages: [newUserMessage("Hello")],
			});
			let wakeAttempts = 0;
			setTurnRunner(async (cid, input) => {
				wakeAttempts++;
				if (wakeAttempts === 1) {
					// Simulate hold active during handleChatInput, then released milliseconds BEFORE pump() resumes!
					const tempHold = await acquireSyncHold({ reason: "Brief pull", owner: "sync", waitMs: 50 });
					assert.equal(tempHold.ok, true);
					const res = await handleChatInput(cid, input);
					assert.equal(res.status, 503);
					const body = (await res.json()) as { code?: string };
					assert.equal(body.code, "sync_hold");
					assert.equal(res.headers.get("x-lh-sync-hold"), "1");
					if (tempHold.ok) tempHold.release();
					assert.equal(isSyncHeld(), false);
					return { status: res.status, code: body.code };
				}
				if (input.type === "steers") {
					const existing = memChats.get(cid)!;
					memChats.set(cid, { ...existing, messages: [...existing.messages, ...input.steers] });
				}
				return 200;
			});
			try {
				const steer = buildProbeHandoffSteer(wakeChatId);
				await deliverJobResult(steer);
				assert.equal(wakeAttempts, 2, "jobs.ts must retry 503 code:sync_hold even after hold already released");
			} finally {
				discardChatDeliveries(wakeChatId);
				setTurnRunner(async (chatId, input) => {
					const res = await handleChatInput(chatId, input);
					if (res.status === 503) {
						const body = await res.json().catch(() => null) as { code?: unknown } | null;
						const code = typeof body?.code === "string"
							? body.code
							: res.headers.get("x-lh-sync-hold") === "1"
								? "sync_hold"
								: undefined;
						return code ? { status: res.status, code } : res.status;
					}
					await res.arrayBuffer().catch(() => undefined);
					return res.status;
				});
			}
		} finally {
			stores.chatStore = origChatStore;
			stores.settingsStore = origSettingsStore;
			if (origOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
			else process.env.OPENROUTER_API_KEY = origOpenRouterKey;
			globalPlugins.__lhPlugins = prevPlugins;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
