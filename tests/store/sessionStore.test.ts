import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionStore } from "../../src/store/sessionStore";
import type { StoredSession } from "../../src/types/session";

describe("SessionStore", () => {
	const tempDir = path.join(process.cwd(), "tmp-test-store");
	const tempFile = path.join(tempDir, "sessions.json");
	let store: SessionStore;

	beforeAll(() => {
		if (!fs.existsSync(tempDir)) {
			fs.mkdirSync(tempDir, { recursive: true });
		}
	});

	afterAll(() => {
		if (fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	beforeEach(() => {
		if (fs.existsSync(tempFile)) {
			fs.unlinkSync(tempFile);
		}
		store = new SessionStore(tempFile, tempDir);
	});

	test("should return empty list initially", async () => {
		const sessions = await store.list();
		expect(sessions).toEqual([]);
	});

	test("should persist and restore a session", async () => {
		const sessionId = "test-session-1";
		const sessionData: StoredSession = {
			conversationId: "conv-1",
			lastStepIdx: 5,
			modelId: "model-x",
			permissionMode: "plan",
			cwd: "/path/to/cwd",
			additionalDirs: ["/path/to/dir"],
			title: "Test Title",
			updatedAt: "2026-06-29T00:00:00Z",
		};

		await store.persist(sessionId, sessionData);

		const restored = await store.restore(sessionId);
		expect(restored).toEqual(sessionData);

		const all = await store.list();
		expect(all).toHaveLength(1);
		expect(all[0]!.sessionId).toBe(sessionId);
		expect(all[0]!.session).toEqual(sessionData);
	});

	test("should return null when restoring non-existent session", async () => {
		const restored = await store.restore("non-existent");
		expect(restored).toBeNull();
	});

	test("should delete a session", async () => {
		const sessionId = "test-session-2";
		const sessionData: StoredSession = {
			conversationId: null,
			lastStepIdx: -1,
			modelId: null,
			permissionMode: null,
			cwd: "",
			additionalDirs: [],
			title: null,
			updatedAt: new Date().toISOString(),
		};

		await store.persist(sessionId, sessionData);

		const deleted = await store.delete(sessionId);
		expect(deleted).toBe(true);

		const restored = await store.restore(sessionId);
		expect(restored).toBeNull();

		const deletedAgain = await store.delete(sessionId);
		expect(deletedAgain).toBe(false);
	});

	test("should preserve all sessions under concurrent multi-process persists", async () => {
		const workerCount = 6;
		const sessionsPerWorker = 10;
		const moduleUrl = new URL(
			"../../src/store/sessionStore.ts",
			import.meta.url,
		).href;
		const workerScript = `
			import { SessionStore } from ${JSON.stringify(moduleUrl)};
			const [file, dir, workerId, countStr] = process.argv.slice(1);
			const store = new SessionStore(file, dir);
			const count = Number(countStr);
			for (let i = 0; i < count; i++) {
				const id = \`worker-\${workerId}-session-\${i}\`;
				await store.persist(id, {
					conversationId: \`conv-\${workerId}-\${i}\`,
					lastStepIdx: i,
					modelId: "gemini-4-neon-high",
					permissionMode: null,
					cwd: "/tmp/work",
					additionalDirs: [],
					title: null,
					updatedAt: new Date().toISOString(),
				});
			}
		`;

		const procs = Array.from({ length: workerCount }, (_, idx) =>
			Bun.spawn(
				[
					process.execPath,
					"-e",
					workerScript,
					tempFile,
					tempDir,
					String(idx),
					String(sessionsPerWorker),
				],
				{ stdout: "pipe", stderr: "pipe" },
			),
		);

		const exitCodes = await Promise.all(procs.map((p) => p.exited));
		expect(exitCodes).toEqual(Array(workerCount).fill(0));

		const all = await store.list();
		expect(all).toHaveLength(workerCount * sessionsPerWorker);
		const ids = new Set(all.map((entry) => entry.sessionId));
		for (let w = 0; w < workerCount; w++) {
			for (let i = 0; i < sessionsPerWorker; i++) {
				expect(ids.has(`worker-${w}-session-${i}`)).toBe(true);
			}
		}

		// No stray lock or temp files left behind.
		const leftover = fs
			.readdirSync(tempDir)
			.filter((name) => name.includes(".tmp") || name.includes(".lock"));
		expect(leftover).toEqual([]);
	});

	test("should not wipe a corrupt sessions.json file on persist or delete", async () => {
		const corruptPayload = '{"sessions": {"existing-session": {"cwd":';
		fs.writeFileSync(tempFile, corruptPayload, "utf-8");

		await store.persist("new-session", {
			conversationId: "conv-new",
			lastStepIdx: 1,
			modelId: null,
			permissionMode: null,
			cwd: "/tmp",
			additionalDirs: [],
			title: null,
			updatedAt: new Date().toISOString(),
		});
		const deleted = await store.delete("existing-session");
		expect(deleted).toBe(false);

		expect(fs.readFileSync(tempFile, "utf-8")).toBe(corruptPayload);
	});

	test("should reclaim a stale lockfile and persist successfully", async () => {
		const lockFile = `${tempFile}.lock`;
		fs.writeFileSync(
			lockFile,
			JSON.stringify({ pid: 99999999, token: "dead", createdAt: 0 }),
			"utf-8",
		);
		const staleTime = new Date(Date.now() - 20_000);
		fs.utimesSync(lockFile, staleTime, staleTime);

		await store.persist("after-stale-lock", {
			conversationId: "conv-stale",
			lastStepIdx: 0,
			modelId: null,
			permissionMode: null,
			cwd: "/tmp",
			additionalDirs: [],
			title: null,
			updatedAt: "2026-12-17T00:00:00Z",
		});

		const restored = await store.restore("after-stale-lock");
		expect(restored?.conversationId).toBe("conv-stale");
		expect(fs.existsSync(lockFile)).toBe(false);
	});
});
