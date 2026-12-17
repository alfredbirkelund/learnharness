"use strict";
/**
 * Encrypted sync-secret storage for Electron main, backed by OS keychain via
 * Electron safeStorage.
 *
 * Ciphertext is persisted strictly OUTSIDE LH_DATA_DIR at
 * `<userData>/sync-secrets.json` (mode 0600, atomic rename).
 *
 * Security boundaries:
 *  - Renderer IPC exposes ONLY `set`, `has`, and `delete` to trusted loopback
 *    windows — plaintext tokens are NEVER returned over renderer IPC.
 *  - The private Next server child reads/writes tokens over inherited Node IPC
 *    (`lh:sync:secrets`), mirroring electron/chatgpt-ipc.cjs.
 *  - Refuses to store plaintext if safeStorage encryption is unavailable.
 */

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const SYNC_SECRETS_IPC_CHANNEL = "lh:sync:secrets";
const KEY_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;

function validateSecretKey(key) {
	if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
		throw new Error("Invalid sync secret key");
	}
	return key;
}

function writeAtomic0600(file, text, io = fs) {
	const dir = path.dirname(file);
	io.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${randomUUID()}.tmp`;
	let fd = null;
	try {
		fd = io.openSync(tmp, "wx", 0o600);
		try {
			if (typeof io.fchmodSync === "function") io.fchmodSync(fd, 0o600);
		} catch {
			/* best effort on platforms without POSIX fchmod */
		}
		io.writeFileSync(fd, text, "utf8");
		if (typeof io.fsyncSync === "function") io.fsyncSync(fd);
		io.closeSync(fd);
		fd = null;
		io.renameSync(tmp, file);
	} catch (error) {
		if (fd !== null) {
			try { io.closeSync(fd); } catch { /* ignore */ }
		}
		try { io.unlinkSync(tmp); } catch { /* ignore */ }
		throw error;
	}
}

function readEnvelope(file, io = fs) {
	let stat;
	try {
		stat = io.lstatSync(file);
	} catch (error) {
		if (error && error.code === "ENOENT") return { version: 1, secrets: Object.create(null) };
		throw error;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error("Unsafe sync-secrets.json path");
	}
	const raw = io.readFileSync(file, "utf8");
	const parsed = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !parsed.secrets || typeof parsed.secrets !== "object" || Array.isArray(parsed.secrets)) {
		throw new Error("Malformed sync-secrets.json");
	}
	const secrets = Object.create(null);
	for (const [k, v] of Object.entries(parsed.secrets)) {
		if (KEY_PATTERN.test(k) && typeof v === "string" && v.length > 0) {
			secrets[k] = v;
		}
	}
	return { version: 1, secrets };
}

function resolveDefaultSafeStorage() {
	try {
		return require("electron").safeStorage ?? null;
	} catch {
		return null;
	}
}

/**
 * Create an encrypted sync-secret store using Electron's `safeStorage`.
 * `safeStorage` and `io` are injectable for unit testing without Electron.
 */
function createSyncSecretsStore({ file, safeStorage, io = fs }) {
	if (!file || typeof file !== "string") {
		throw new Error("sync-secrets store requires a file path");
	}
	const storage = safeStorage !== undefined ? safeStorage : resolveDefaultSafeStorage();

	function isAvailable() {
		try {
			return Boolean(
				storage &&
				typeof storage.isEncryptionAvailable === "function" &&
				storage.isEncryptionAvailable() &&
				typeof storage.encryptString === "function" &&
				typeof storage.decryptString === "function",
			);
		} catch {
			return false;
		}
	}

	function requireAvailable() {
		if (!isAvailable()) {
			throw new Error("OS keychain encryption (Electron safeStorage) is unavailable; refusing to store sync secret in plaintext.");
		}
	}

	function set(key, value) {
		validateSecretKey(key);
		if (typeof value !== "string" || value.length === 0 || value.length > 16_384) {
			throw new Error("Invalid sync secret value");
		}
		requireAvailable();
		const encrypted = storage.encryptString(value);
		const ciphertext = Buffer.from(encrypted).toString("base64");
		const envelope = readEnvelope(file, io);
		envelope.secrets[key] = ciphertext;
		writeAtomic0600(file, `${JSON.stringify({ version: 1, secrets: envelope.secrets }, null, "\t")}\n`, io);
	}

	function has(key) {
		validateSecretKey(key);
		try {
			const envelope = readEnvelope(file, io);
			return typeof envelope.secrets[key] === "string" && envelope.secrets[key].length > 0;
		} catch {
			return false;
		}
	}

	function get(key) {
		validateSecretKey(key);
		const envelope = readEnvelope(file, io);
		const ciphertext = envelope.secrets[key];
		if (!ciphertext) return null;
		requireAvailable();
		return storage.decryptString(Buffer.from(ciphertext, "base64"));
	}

	function remove(key) {
		validateSecretKey(key);
		const envelope = readEnvelope(file, io);
		if (!Object.prototype.hasOwnProperty.call(envelope.secrets, key)) return false;
		delete envelope.secrets[key];
		writeAtomic0600(file, `${JSON.stringify({ version: 1, secrets: envelope.secrets }, null, "\t")}\n`, io);
		return true;
	}

	function keys() {
		try {
			return Object.keys(readEnvelope(file, io).secrets).sort();
		} catch {
			return [];
		}
	}

	return {
		file,
		isAvailable,
		set,
		has,
		get,
		delete: remove,
		keys,
	};
}

/** Private Node child IPC bridge for the server process (never exposed to renderer). */
function attachSyncSecretsChild(child, store) {
	let disposed = false;
	const send = (packet) => {
		if (!disposed && child.connected) {
			try {
				child.send({ channel: SYNC_SECRETS_IPC_CHANNEL, ...packet }, () => {});
			} catch {
				/* child exited */
			}
		}
	};
	const listener = (message) => {
		if (disposed || !message || message.channel !== SYNC_SECRETS_IPC_CHANNEL || typeof message.id !== "string" || message.id.length > 100) {
			return;
		}
		const { id, op, key, value } = message;
		try {
			let result;
			if (op === "get") result = store.get(key);
			else if (op === "set") { store.set(key, value); result = true; }
			else if (op === "has") result = store.has(key);
			else if (op === "delete") result = store.delete(key);
			else throw new Error("Unsupported sync secret operation");
			send({ id, op, ok: true, value: result });
		} catch (error) {
			send({ id, op, ok: false, error: error instanceof Error ? error.message : "Sync secret operation failed" });
		}
	};
	child.on("message", listener);
	return {
		dispose() {
			disposed = true;
			child.removeListener("message", listener);
		},
	};
}

/** Register renderer-facing secret management IPC (set / has / delete ONLY — never get). */
function registerSyncSecretsIPC({ ipcMain, BrowserWindow, trustedAppWindows, origin, store, trustedSender }) {
	const requireTrusted = (event) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!trustedAppWindows.has(win) || !trustedSender(event, origin, BrowserWindow)) {
			throw new Error("Untrusted desktop sync request.");
		}
	};

	ipcMain.handle("lh:sync:secret-set", (event, key, value) => {
		requireTrusted(event);
		store.set(key, value);
		return { ok: true };
	});

	ipcMain.handle("lh:sync:secret-has", (event, key) => {
		requireTrusted(event);
		return { ok: true, has: store.has(key) };
	});

	ipcMain.handle("lh:sync:secret-delete", (event, key) => {
		requireTrusted(event);
		return { ok: true, deleted: store.delete(key) };
	});
}

module.exports = {
	SYNC_SECRETS_IPC_CHANNEL,
	validateSecretKey,
	createSyncSecretsStore,
	attachSyncSecretsChild,
	registerSyncSecretsIPC,
};
