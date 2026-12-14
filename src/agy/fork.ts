import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { client, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import { conversationDbPath } from "../conversation/database";

export const checkpointKey = "cursor-acp/checkpoint";

export function supportsTurnFork(version: string) {
	return Bun.semver.satisfies(version.trim(), ">=1.5.28");
}

export function forkCapability(version: string) {
	if (supportsTurnFork(version)) return { _meta: { [checkpointKey]: true } };
	return Bun.semver.satisfies(version.trim(), ">=1.5.23") ? {} : undefined;
}

export function forkLastStep(dir: string, id: string) {
	const db = new Database(conversationDbPath(dir, id), { readonly: true });
	try {
		const row = db
			.query<{ idx: number }, []>(
				"SELECT idx FROM steps ORDER BY idx DESC LIMIT 1",
			)
			.get();
		if (!row) throw new Error("Missing forked AGY history");
		return row.idx;
	} finally {
		db.close();
	}
}

export function turnCheckpoint(
	dir: string,
	id: string,
	after: number,
	end: number,
) {
	const file = conversationDbPath(dir, id);
	if (!existsSync(file)) return;
	const db = new Database(file, { readonly: true });
	try {
		const row = db
			.query<{ idx: number; step_type: number }, [number, number]>(
				"SELECT idx, step_type FROM steps WHERE idx > ? AND idx <= ? AND step_type IN (14,15) ORDER BY idx DESC LIMIT 1",
			)
			.get(after, end);
		if (row?.step_type === 15) {
			return `step-${row.idx}`;
		}
	} finally {
		db.close();
	}
}

export async function forkConversation(
	binary: string,
	cwd: string,
	sessionId: string,
	messageId: unknown,
) {
	if (
		messageId !== undefined &&
		(typeof messageId !== "string" || !/^step-\d+$/.test(messageId))
	) {
		throw RequestError.invalidParams(undefined, "Invalid AGY checkpoint");
	}
	const child = Bun.spawn([binary, "acp"], {
		cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	const timeout = setTimeout(() => child.kill(), 30000);
	try {
		const stream = ndJsonStream(
			new WritableStream<Uint8Array>({
				async write(bytes) {
					child.stdin.write(bytes);
					await child.stdin.flush();
				},
			}),
			child.stdout,
		);
		return await client({ name: "agy-acp" }).connectWith(
			stream,
			async (ctx) => {
				const info = await ctx.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: {},
				});
				if (
					!info.agentCapabilities?.sessionCapabilities?.fork ||
					(messageId !== undefined &&
						!supportsTurnFork(info.agentInfo?.version ?? ""))
				) {
					throw new Error("AGY does not support the requested fork");
				}
				const result = await ctx.request("session/fork", {
					sessionId,
					cwd,
					mcpServers: [],
					...(messageId === undefined
						? {}
						: {
								_meta: { jetbrains: { air: { fork: { messageId } } } },
							}),
				});
				if (!result.sessionId || result.sessionId === sessionId) {
					throw new Error("AGY did not create an independent conversation");
				}
				return result.sessionId;
			},
		);
	} finally {
		clearTimeout(timeout);
		child.stdin.end();
		child.kill();
	}
}
