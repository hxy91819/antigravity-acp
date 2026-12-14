import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	forkConversation,
	forkLastStep,
	supportsTurnFork,
	turnCheckpoint,
} from "../../src/agy/fork";

test("checkpoints use the final assistant step in the requested turn only", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-fork-"));
	try {
		const db = new Database(join(dir, "test.db"));
		db.exec(
			"CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER); INSERT INTO steps VALUES (0,14),(1,15),(2,23),(3,14),(4,15),(5,15),(6,23)",
		);
		db.close();
		expect(turnCheckpoint(dir, "test", -1, 2)).toBe("step-1");
		expect(turnCheckpoint(dir, "test", -1, 3)).toBeUndefined();
		expect(turnCheckpoint(dir, "test", 2, 6)).toBe("step-5");
		expect(turnCheckpoint(dir, "test", 5, 6)).toBeUndefined();
		expect(forkLastStep(dir, "test")).toBe(6);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rejects malformed checkpoints instead of forking the tip", async () => {
	await expect(
		forkConversation("unused", ".", "source", "bad"),
	).rejects.toThrow("Invalid AGY checkpoint");
});

test("does not advertise historical forks for older AGY releases", () => {
	expect(supportsTurnFork("1.5.27")).toBe(false);
	expect(supportsTurnFork("1.5.28\n")).toBe(true);
	expect(supportsTurnFork("unknown")).toBe(false);
});

test("older ACP servers only report native tip forks", async () => {
	const { forkCapability } = await import("../../src/agy/fork");
	expect(forkCapability("1.5.22")).toBeUndefined();
	expect(forkCapability("1.5.23")).toEqual({});
	expect(forkCapability("1.5.28")).toEqual({
		_meta: { "cursor-acp/checkpoint": true },
	});
});
