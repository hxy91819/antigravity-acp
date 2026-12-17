// Persistent session bindings at ~/.agy-acp/sessions.json.
//
// Multiple ACP server processes (e.g. concurrent threads and catalog probes)
// share the same sessions.json file. Writes are serialized both in-process
// (writeChain) and across processes (exclusive lockfile with stale-lock
// recovery), committed atomically via a unique per-write temp file + rename.
// Corrupt or unreadable files are never silently overwritten as empty.

import * as fs from "node:fs";
import * as path from "node:path";
import { SESSIONS_FILE, STATE_DIR } from "../constants";
import type { StoredSession } from "../types/session";

interface DiskStore {
	sessions: Record<string, StoredSession>;
}

const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 10_000;
const DEAD_PID_GRACE_MS = 250;

function isErrno(err: unknown, code: string): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		"code" in err &&
		(err as { code?: unknown }).code === code
	);
}

function isPidDead(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		return isErrno(err, "ESRCH");
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDiskStore(text: string): DiskStore {
	const parsed = JSON.parse(text) as unknown;
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("sessions.json root must be an object");
	}
	const raw = (parsed as { sessions?: unknown }).sessions;
	if (raw === undefined) {
		return { sessions: {} };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error("sessions.json 'sessions' field must be an object");
	}
	const sessions: Record<string, StoredSession> = {};
	for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
			sessions[id] = normalizeSession(entry as Record<string, unknown>);
		}
	}
	return { sessions };
}

/** Normalize a raw session record from disk, supporting both camelCase (current)
 *  and snake_case (legacy) field names written by previous implementations. */
function normalizeSession(raw: Record<string, unknown>): StoredSession {
	const conversationId =
		(raw.conversationId as string | null | undefined) ??
		(raw.conversation_id as string | null | undefined) ??
		null;
	const lastStepIdx =
		(raw.lastStepIdx as number | undefined) ??
		(raw.last_step_idx as number | undefined) ??
		-1;
	const modelId =
		(raw.modelId as string | null | undefined) ??
		(raw.model_id as string | null | undefined) ??
		null;
	const permissionMode =
		(raw.permissionMode as string | null | undefined) ??
		(raw.permission_mode as string | null | undefined) ??
		null;
	const additionalDirs = Array.isArray(raw.additionalDirs)
		? (raw.additionalDirs as string[]).filter((d) => typeof d === "string")
		: [];
	return {
		conversationId,
		lastStepIdx,
		modelId,
		permissionMode,
		cwd: (raw.cwd as string | undefined) ?? "",
		additionalDirs,
		title: (raw.title as string | null | undefined) ?? null,
		updatedAt:
			(raw.updatedAt as string | undefined) ?? new Date().toISOString(),
	};
}

export class SessionStore {
	private writeChain: Promise<void> = Promise.resolve();
	private readonly lockFile: string;

	constructor(
		private readonly file: string = SESSIONS_FILE,
		private readonly dir: string = STATE_DIR,
	) {
		this.lockFile = `${this.file}.lock`;
	}

	/** Restore a persisted session, or null if not found. */
	async restore(sessionId: string): Promise<StoredSession | null> {
		const session = (await this.load()).sessions[sessionId];
		return session ?? null;
	}

	/** List all persisted sessions. */
	async list(): Promise<Array<{ sessionId: string; session: StoredSession }>> {
		const store = await this.load();
		return Object.entries(store.sessions).map(([sessionId, session]) => ({
			sessionId,
			session,
		}));
	}

	/** Delete a session from persistent storage. Returns true if it existed.
	 *  Serialized in-process and cross-process to prevent races with concurrent
	 *  persist/delete calls across ACP server instances. */
	delete(sessionId: string): Promise<boolean> {
		let found = false;
		const task = this.writeChain
			.then(() =>
				this.withLock(() => {
					const store = this.readStoreStrict();
					if (!(sessionId in store.sessions)) return;
					found = true;
					delete store.sessions[sessionId];
					this.writeStoreAtomic(store);
				}),
			)
			.catch((err) => {
				console.error(
					`[agy-acp] WARN: failed to delete session: ${(err as Error).message}`,
				);
			});
		this.writeChain = task;
		return task.then(() => found);
	}

	/** Persist a session binding. Resolves once written (writes are serialized). */
	persist(sessionId: string, session: StoredSession): Promise<void> {
		this.writeChain = this.writeChain
			.then(() => this.writeOne(sessionId, session))
			.catch((err) => {
				console.error(
					`[agy-acp] WARN: failed to persist session: ${(err as Error).message}`,
				);
			});
		return this.writeChain;
	}

	private async load(): Promise<DiskStore> {
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				return this.readStoreStrict();
			} catch (err) {
				if (attempt === 0) {
					await sleep(25);
					continue;
				}
				console.error(
					`[agy-acp] WARN: failed to read session store: ${(err as Error).message}`,
				);
				return { sessions: {} };
			}
		}
		return { sessions: {} };
	}

	private readStoreStrict(): DiskStore {
		let text: string;
		try {
			text = fs.readFileSync(this.file, "utf-8");
		} catch (err) {
			if (isErrno(err, "ENOENT")) {
				return { sessions: {} };
			}
			throw err;
		}
		return parseDiskStore(text);
	}

	private writeStoreAtomic(store: DiskStore): void {
		const targetDir = path.dirname(this.file);
		fs.mkdirSync(this.dir, { recursive: true });
		if (targetDir !== this.dir) {
			fs.mkdirSync(targetDir, { recursive: true });
		}
		const tmp = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
			fs.renameSync(tmp, this.file);
		} catch (err) {
			try {
				fs.unlinkSync(tmp);
			} catch {
				// ignore cleanup failure
			}
			throw err;
		}
	}

	private async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
		const targetDir = path.dirname(this.lockFile);
		fs.mkdirSync(this.dir, { recursive: true });
		if (targetDir !== this.dir) {
			fs.mkdirSync(targetDir, { recursive: true });
		}

		const token = `${process.pid}:${crypto.randomUUID()}`;
		const deadline = Date.now() + LOCK_TIMEOUT_MS;

		while (true) {
			let fd: number | null = null;
			try {
				fd = fs.openSync(this.lockFile, "wx", 0o600);
				fs.writeSync(
					fd,
					JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
				);
				fs.closeSync(fd);
				fd = null;
				break;
			} catch (err) {
				if (fd !== null) {
					try {
						fs.closeSync(fd);
					} catch {
						// ignore
					}
				}
				if (!isErrno(err, "EEXIST")) {
					throw err;
				}
				if (this.tryReclaimStaleLock()) {
					continue;
				}
				if (Date.now() >= deadline) {
					throw new Error(
						`Timed out waiting for session store lock: ${this.lockFile}`,
					);
				}
				await sleep(5 + Math.floor(Math.random() * 15));
			}
		}

		try {
			return await fn();
		} finally {
			this.releaseLock(token);
		}
	}

	private tryReclaimStaleLock(): boolean {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(this.lockFile);
		} catch (err) {
			return isErrno(err, "ENOENT");
		}
		const ageMs = Date.now() - stat.mtimeMs;
		let stale = ageMs > STALE_LOCK_MS;
		if (!stale && ageMs > DEAD_PID_GRACE_MS) {
			try {
				const raw = JSON.parse(fs.readFileSync(this.lockFile, "utf-8")) as {
					pid?: unknown;
				};
				if (typeof raw.pid === "number" && isPidDead(raw.pid)) {
					stale = true;
				}
			} catch {
				// Lock file may still be mid-write; rely on STALE_LOCK_MS.
			}
		}
		if (!stale) return false;

		const reclaimed = `${this.lockFile}.stale.${process.pid}.${crypto.randomUUID()}`;
		try {
			fs.renameSync(this.lockFile, reclaimed);
		} catch {
			return false;
		}
		try {
			fs.unlinkSync(reclaimed);
		} catch {
			// ignore
		}
		return true;
	}

	private releaseLock(token: string): void {
		try {
			const raw = JSON.parse(fs.readFileSync(this.lockFile, "utf-8")) as {
				token?: unknown;
			};
			if (raw.token !== token) return;
			fs.unlinkSync(this.lockFile);
		} catch {
			// ignore if already removed
		}
	}

	private async writeOne(
		sessionId: string,
		session: StoredSession,
	): Promise<void> {
		await this.withLock(() => {
			const store = this.readStoreStrict();
			store.sessions[sessionId] = session;
			this.writeStoreAtomic(store);
		});
	}
}
