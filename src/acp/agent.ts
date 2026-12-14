// ACP method surface for the agy agent: session lifecycle, prompting, history
// replay, model/permission configuration.

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	AuthenticateResponse,
	ForkSessionRequest,
	CloseSessionResponse,
	DeleteSessionResponse,
	InitializeResponse,
	ListSessionsResponse,
	LoadSessionResponse,
	LogoutResponse,
	NewSessionResponse,
	PromptResponse,
	ResumeSessionResponse,
	SessionConfigOption,
	SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import { BinaryReader } from "@bufbuild/protobuf/wire";
import {
	type DiscoveredModel,
	detectSteerPlugin,
	discoverModels,
	runNonInteractivePrompt,
} from "../agy/process";
import { checkpointKey, forkConversation, forkLastStep, forkCapability, turnCheckpoint } from "../agy/fork";
import { formatUsageOutput } from "../agy/usage-format";
import {
	AUTH_METHOD_ID,
	AVAILABLE_COMMANDS,
	DEFAULT_MODE_ID,
	MODE_CONFIG_ID,
	MODEL_CONFIG_ID,
	MODELS_CACHE_FILE,
	PLAN_MODE_ID,
	SANDBOX_CONFIG_ID,
	STATE_DIR,
} from "../constants";
import { ReplayCache } from "../conversation/replay";
import { SessionStore } from "../store/sessionStore";
import { newSession, type Session } from "../types/session";
import { Adapter, type PromptOutcome } from "./adapter";
import type { AcpClient } from "./client";
import { SessionManager } from "./sessions";

export interface AgentConfig {
	binary: string;
	conversationsDir: string;
	workingDir: string;
	skipNarration: boolean;
	version: string;
	stateDir?: string;
}

type Json = Record<string, unknown>;

interface ConfigResult {
	configOptions: SessionConfigOption[];
}

const DEFAULT_MODELS: DiscoveredModel[] = [
	{ value: "gemini-3.6-flash-medium", name: "Gemini 3.6 Flash (Medium)" },
	{ value: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)" },
];

export class AgyAcpAgent {
	private readonly sessions: SessionManager;
	private readonly adapter: Adapter;
	private readonly replayCache = new ReplayCache();
	private readonly steerPluginReady: Promise<boolean>;
	private readonly modelsReady: Promise<void>;
	private readonly stateDir: string;
	private readonly modelsCacheFile: string;
	private availableModels: DiscoveredModel[] = [];
	// Tracks which AcpClient is serving each session so async updates can be pushed.
	private readonly activeClients = new Map<string, AcpClient>();

	constructor(private readonly config: AgentConfig) {
		this.stateDir = config.stateDir ?? STATE_DIR;
		this.modelsCacheFile =
			config.stateDir !== undefined
				? path.join(this.stateDir, "models.json")
				: MODELS_CACHE_FILE;
		this.sessions = new SessionManager(
			new SessionStore(
				path.join(this.stateDir, "sessions.json"),
				this.stateDir,
			),
		);
		this.adapter = new Adapter({
			binary: config.binary,
			conversationsDir: config.conversationsDir,
			workingDir: config.workingDir,
			skipNarration: config.skipNarration,
		});
		this.steerPluginReady = detectSteerPlugin(config.binary).then(
			(available) => available && process.platform !== "win32",
		);
		// Attempt to load models from cache immediately for fast startup.
		try {
			if (fs.existsSync(this.modelsCacheFile)) {
				const cached = JSON.parse(
					fs.readFileSync(this.modelsCacheFile, "utf-8"),
				);
				if (Array.isArray(cached) && cached.length > 0) {
					// Normalize cached items to DiscoveredModel structure for backwards compatibility with legacy string[] cache files.
					this.availableModels = cached
						.map((item: any) =>
							typeof item === "string" ? { value: item, name: item } : item,
						)
						.filter(
							(item): item is DiscoveredModel =>
								typeof item?.value === "string" &&
								typeof item?.name === "string" &&
								/^[a-z0-9][a-z0-9._-]+$/i.test(item.value),
						);
				}
			}
		} catch {
			// ignore
		}

		// Kick off model discovery in the background; update cache and push
		// config_option_update to all active sessions if the list changes.
		this.modelsReady = discoverModels(config.binary)
			.then((models) => {
				const changed =
					JSON.stringify(models) !== JSON.stringify(this.availableModels);
				if (changed && models.length > 0) {
					this.availableModels = models;
					this.pushConfigOptionUpdates();
					try {
						fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
						const tmpFile = `${this.modelsCacheFile}.${process.pid}.tmp`;
						fs.writeFileSync(tmpFile, JSON.stringify(models), { mode: 0o600 });
						fs.renameSync(tmpFile, this.modelsCacheFile);
					} catch {
						// ignore
					}
				}
			})
			.catch(() => {});
	}

	// --- ACP methods ---------------------------------------------------------

	listModels() {
		const models = this.availableModels.length > 0 ? this.availableModels : DEFAULT_MODELS;
		return {
			models: models.map((m) => ({
				id: m.value,
				name: m.name,
				description: `Google Antigravity ${m.name}`,
			})),
			currentModelId: models[0]?.value,
		};
	}

	async initialize(): Promise<InitializeResponse> {
		const steerAvailable = await this.steerPluginReady;
		this.adapter.setSteerAvailable(steerAvailable);
		const version = this.config.binary && Bun.spawnSync(
			[this.config.binary, "--version"], { timeout: 3000 },
		).stdout.toString();
		const response: InitializeResponse = {
			protocolVersion: 1,
			agentInfo: { name: "Antigravity", version: this.config.version },
			agentCapabilities: {
				loadSession: true,
				// `image: true` because promptText() already writes attached images to a
				// private temp file and directs agy's view_file tool at it (see writeImage
				// below). `audio` stays unset: agy has no equivalent ingestion path yet.
				promptCapabilities: { image: true, embeddedContext: true },
				sessionCapabilities: {
					fork: forkCapability(version || ""),
					list: {},
					delete: {},
					resume: {},
					close: {},
					additionalDirectories: {},
				},
				auth: { logout: {} },
			},
			authMethods: [
				{
					id: AUTH_METHOD_ID,
					name: "Google Sign In",
					description:
						"Antigravity uses Google OAuth2 credentials managed by the agy CLI. " +
						"Run `agy` to configure authentication if needed.",
				},
			],
		};
		return steerAvailable
			? { ...response, _meta: { midTurnSteering: true } }
			: response;
	}

	/** ACP authenticate — verify agy binary is accessible (credentials managed by agy). */
	authenticate(params: { methodId?: string }): AuthenticateResponse {
		if (params.methodId && params.methodId !== AUTH_METHOD_ID) {
			throw RequestError.invalidParams(
				undefined,
				`unknown auth method: ${params.methodId}`,
			);
		}
		return {};
	}

	/** ACP logout — no-op since agy manages its own OAuth state. */
	logout(): LogoutResponse {
		return {};
	}

	newSession(
		params: { cwd?: string; additionalDirectories?: string[] },
		client: AcpClient,
	): NewSessionResponse {
		const cwd = params.cwd || this.config.workingDir;
		const additionalDirs = params.additionalDirectories ?? [];
		const { sessionId, session } = this.sessions.create(cwd, additionalDirs);
		session.modelId = this.availableModels[0]?.value ?? null;
		this.activeClients.set(sessionId, client);
		this.announceSession(client, sessionId, session);
		return { sessionId, ...this.configResult(session) };
	}

	async forkSession(params: ForkSessionRequest, client: AcpClient) {
		const source = await this.sessions.ensure(params.sessionId);
		if (!source?.conversationId) throw RequestError.resourceNotFound(params.sessionId);
		const cwd = params.cwd || source.cwd;
		const conversationId = await forkConversation(
			this.config.binary, cwd, source.conversationId, params._meta?.[checkpointKey],
		);
		const lastStepIdx = forkLastStep(this.config.conversationsDir, conversationId);
		const { sessionId, session } = this.sessions.create(cwd, params.additionalDirectories ?? source.additionalDirs);
		session.conversationId = conversationId;
		session.lastStepIdx = lastStepIdx;
		session.modelId = source.modelId;
		session.permissionMode = source.permissionMode;
		session.sandbox = source.sandbox;
		await this.sessions.persist(sessionId, session);
		this.activeClients.set(sessionId, client);
		this.announceSession(client, sessionId, session);
		return { sessionId, ...this.configResult(session) };
	}

	async loadSession(
		params: {
			sessionId?: string;
			cwd?: string;
			additionalDirectories?: string[];
		},
		client: AcpClient,
	): Promise<LoadSessionResponse> {
		const sessionId = this.requireSessionId(params.sessionId);
		const session = await this.sessions.ensure(sessionId);
		if (!session) throw RequestError.resourceNotFound(sessionId);

		if (params.cwd && params.cwd !== session.cwd) {
			session.cwd = params.cwd;
		}
		if (params.additionalDirectories) {
			session.additionalDirs = params.additionalDirectories;
		}
		if (!session.modelId && this.availableModels.length > 0) {
			session.modelId = this.availableModels[0]!.value;
		}

		if (session.conversationId) {
			const replay = this.replayCache.get(
				this.config.conversationsDir,
				session.conversationId,
				{ skipNarration: this.config.skipNarration, cwd: session.cwd },
			);
			if (replay && replay.updates.length > 0) {
				for (const update of replay.updates) {
					await client.update(sessionId, update);
				}
				session.lastStepIdx = replay.maxIdx;
				await this.sessions.persist(sessionId, session);
			}
		}

		this.activeClients.set(sessionId, client);
		this.announceSession(client, sessionId, session);
		return this.configResult(session);
	}

	async resumeSession(
		params: {
			sessionId?: string;
			cwd?: string;
			additionalDirectories?: string[];
		},
		client: AcpClient,
	): Promise<ResumeSessionResponse> {
		const sessionId = this.requireSessionId(params.sessionId);
		const session = await this.sessions.ensure(sessionId);
		if (!session) throw RequestError.resourceNotFound(sessionId);

		let dirty = false;
		if (params.cwd && params.cwd !== session.cwd) {
			session.cwd = params.cwd;
			dirty = true;
		}
		if (params.additionalDirectories) {
			session.additionalDirs = params.additionalDirectories;
			dirty = true;
		}
		if (!session.modelId && this.availableModels.length > 0) {
			session.modelId = this.availableModels[0]!.value;
			dirty = true;
		}
		if (dirty) await this.sessions.persist(sessionId, session);

		this.activeClients.set(sessionId, client);
		this.announceSession(client, sessionId, session);
		return this.configResult(session);
	}

	/** List all known sessions. */
	async listSessions(params: { cwd?: string }): Promise<ListSessionsResponse> {
		const all = await this.sessions.list();
		const sessions = all
			.filter((entry) => !params.cwd || entry.session.cwd === params.cwd)
			.map((entry) => ({
				sessionId: entry.sessionId,
				cwd: entry.session.cwd || this.config.workingDir,
				title: entry.session.title ?? null,
				updatedAt: entry.session.updatedAt ?? null,
			}));
		return { sessions };
	}

	/** Delete a session from persistent storage. */
	async deleteSession(params: {
		sessionId?: string;
	}): Promise<DeleteSessionResponse> {
		const sessionId = this.requireSessionId(params.sessionId);
		this.adapter.cancel(sessionId);
		const deleted = await this.sessions.delete(sessionId);
		if (!deleted) throw RequestError.resourceNotFound(sessionId);
		this.activeClients.delete(sessionId);
		return {};
	}

	/** Close a session: cancel any in-flight prompt and free in-memory state. */
	closeSession(params: { sessionId?: string }): CloseSessionResponse {
		const sessionId = params.sessionId;
		if (sessionId) {
			this.adapter.cancel(sessionId);
			this.sessions.evict(sessionId);
			this.activeClients.delete(sessionId);
		}
		return {};
	}

	async prompt(
		params: { sessionId?: string; prompt?: unknown },
		client: AcpClient,
	): Promise<PromptResponse> {
		const sessionId = this.requireSessionId(params.sessionId);

		let session = await this.sessions.ensure(sessionId);
		if (!session) {
			// Unknown session: create a fresh binding so prompts still work.
			session = newSession(this.config.workingDir);
			this.sessions.adopt(sessionId, session);
		}

		const active = this.adapter.hasActiveRun(sessionId);
		const userText = rawPromptText(params.prompt).trim();
		if (active) {
			if (!isSteerablePrompt(params.prompt)) {
				throw RequestError.invalidParams(
					undefined,
					"Prompt already in flight. This content requires a separate prompt.",
				);
			}
			if (userText.startsWith("/")) {
				throw RequestError.invalidParams(
					undefined,
					"Prompt already in flight. Slash commands require a separate prompt.",
				);
			}
		}
		if (!active && (userText === "/usage" || userText.startsWith("/usage "))) {
			const output = await runNonInteractivePrompt(
				this.config.binary,
				"/usage",
				session.cwd,
			);
			await client.update(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text: output ? formatUsageOutput(output) : "No usage data available.",
				},
			});
			return { stopReason: "end_turn" };
		}

		const previousStep = session.lastStepIdx;
		if (!active) {
			let effectiveModel = this.resolveEffectiveModel(session);
			if (effectiveModel === null) {
				await this.modelsReady;
				effectiveModel = this.resolveEffectiveModel(session);
			}
			if (effectiveModel === null) {
				throw RequestError.internalError(
					undefined,
					"No Antigravity model is selected and model discovery returned no models; refusing to run agy with an implicit default.",
				);
			}
			session.modelId = effectiveModel;
		}

		const requestedModelId = session.modelId;
		const imagePaths: string[] = [];
		let outcome: PromptOutcome | undefined;
		try {
			const rawText =
				active && isPlainTextPrompt(params.prompt)
					? userText
					: promptText(params.prompt, imagePaths);
			outcome = await this.adapter.runPrompt(
				sessionId,
				session,
				rawText,
				client,
			);
		} finally {
			if (
				outcome === undefined ||
				(active && outcome.error && !outcome.steerSubmitted)
			) {
				for (const imagePath of imagePaths) {
					try {
						fs.rmSync(imagePath, { force: true });
					} catch (error) {
						console.warn(
							"[agy-acp] Could not remove an unused image attachment",
							error,
						);
					}
				}
			}
		}

		if (outcome.steered) {
			if (outcome.error) {
				throw RequestError.internalError(undefined, outcome.error);
			}
			return { stopReason: "end_turn" };
		}

		// Record the steps even when the turn failed, so the next prompt does not
		// re-read them (e.g. a stale 429 after the quota has reset).
		if (session.conversationId === null) {
			session.conversationId = outcome.conversationId;
		}
		if (outcome.conversationId !== null) {
			session.lastStepIdx = outcome.lastStepIdx;
			session.updatedAt = new Date().toISOString();
			const observedModel = readObservedTurnModel(
				this.config.conversationsDir,
				outcome.conversationId,
				this.availableModels,
			);
			if (
				observedModel !== null &&
				requestedModelId !== null &&
				observedModel !== requestedModelId
			) {
				console.warn(
					`[agy-acp] WARN: requested model "${requestedModelId}" but agy executed "${observedModel}"`,
				);
				session.modelId = observedModel;
				const opts = this.configOptions(session);
				if (opts.length > 0) {
					await client
						.update(sessionId, {
							sessionUpdate: "config_option_update",
							configOptions: opts,
						} as never)
						.catch(() => {});
				}
			}
			await this.sessions.persist(sessionId, session);
		}

		if (outcome.error)
			throw RequestError.internalError(undefined, outcome.error);

		const point = outcome.stopReason === "end_turn" && outcome.conversationId && this.config.conversationsDir
			? turnCheckpoint(this.config.conversationsDir, outcome.conversationId, previousStep, outcome.lastStepIdx)
			: undefined;
		return point
			? { stopReason: outcome.stopReason, _meta: { [checkpointKey]: point } }
			: { stopReason: outcome.stopReason };
	}

	cancel(params: { sessionId?: string }): void {
		if (params.sessionId) this.adapter.cancel(params.sessionId);
	}

	/** SDK-native config setter (session/set_config_option). */
	async setConfigOption(params: {
		sessionId?: string;
		configId?: string;
		value?: unknown;
	}): Promise<SetSessionConfigOptionResponse> {
		const sessionId = this.requireSessionId(params.sessionId);
		if (
			params.configId !== MODEL_CONFIG_ID &&
			params.configId !== MODE_CONFIG_ID &&
			params.configId !== SANDBOX_CONFIG_ID
		) {
			throw RequestError.invalidParams(
				undefined,
				`unknown configId: ${params.configId}`,
			);
		}
		const session = await this.requireSession(sessionId);
		if (params.configId === SANDBOX_CONFIG_ID) {
			if (typeof params.value !== "boolean") {
				throw RequestError.invalidParams(
					undefined,
					"sandbox value must be a boolean",
				);
			}
			session.sandbox = params.value;
		} else {
			const value = typeof params.value === "string" ? params.value : "";
			if (!value) throw RequestError.invalidParams(undefined, "missing value");
			if (params.configId === MODEL_CONFIG_ID) {
				if (this.availableModels.length === 0) {
					await this.modelsReady;
				}
				if (
					this.availableModels.length > 0 &&
					!this.availableModels.some((m) => m.value === value)
				) {
					throw RequestError.invalidParams(
						undefined,
						`unknown model: ${value}`,
					);
				}
				session.modelId = value;
			} else if (params.configId === MODE_CONFIG_ID) {
				session.permissionMode = value;
			}
		}
		await this.sessions.persist(sessionId, session);
		return { configOptions: this.configOptions(session) };
	}

	listResources(): Json {
		return { resources: [] };
	}
	listPrompts(): Json {
		return { prompts: [] };
	}
	listTools(): Json {
		return { tools: [] };
	}

	// --- helpers -------------------------------------------------------------

	private requireSessionId(sessionId: string | undefined): string {
		if (!sessionId) {
			throw RequestError.invalidParams(undefined, "missing sessionId");
		}
		return sessionId;
	}

	private async requireSession(sessionId: string): Promise<Session> {
		const session = await this.sessions.ensure(sessionId);
		if (!session) throw RequestError.resourceNotFound(sessionId);
		return session;
	}

	/** Push config_option_update to every active session once models are known. */
	private pushConfigOptionUpdates(): void {
		for (const [sessionId, client] of this.activeClients) {
			void this.sessions.ensure(sessionId).then((session) => {
				if (!session) return;
				const opts = this.configOptions(session);
				if (opts.length === 0) return;
				void client
					.update(sessionId, {
						sessionUpdate: "config_option_update",
						configOptions: opts,
					} as never)
					.catch(() => {});
			});
		}
	}

	/** Send post-response notifications: commands, current mode, and config options (if ready). */
	private announceSession(
		client: AcpClient,
		sessionId: string,
		session: Session,
	): void {
		setTimeout(async () => {
			await client
				.update(sessionId, {
					sessionUpdate: "available_commands_update",
					availableCommands: AVAILABLE_COMMANDS,
				} as never)
				.catch(() => {});

			// Push config options if model discovery already finished.
			const opts = this.configOptions(session);
			if (opts.length > 0) {
				await client
					.update(sessionId, {
						sessionUpdate: "config_option_update",
						configOptions: opts,
					} as never)
					.catch(() => {});
			}
		}, 50);
	}

	private configResult(session: Session): ConfigResult {
		return {
			configOptions: this.configOptions(session),
		};
	}

	private resolveEffectiveModel(session: Session): string | null {
		if (
			typeof session.modelId === "string" &&
			session.modelId.trim().length > 0
		) {
			return session.modelId;
		}
		return this.availableModels[0]?.value ?? null;
	}

	private configOptions(session: Session): SessionConfigOption[] {
		const options: SessionConfigOption[] = [];
		const models = this.availableModels;

		if (models.length > 0) {
			const currentModel =
				this.resolveEffectiveModel(session) ?? "gemini-3.6-flash-medium";
			const optionItems = models.map((m) => ({
				value: m.value,
				name: m.name,
			}));
			if (!optionItems.some((item) => item.value === currentModel)) {
				optionItems.push({ value: currentModel, name: currentModel });
			}
			options.push({
				id: MODEL_CONFIG_ID,
				name: "Model",
				category: "model",
				type: "select",
				currentValue: currentModel,
				options: optionItems,
			});
		}

		const currentMode =
			session.permissionMode === PLAN_MODE_ID ? PLAN_MODE_ID : DEFAULT_MODE_ID;

		options.push({
			id: MODE_CONFIG_ID,
			name: "Mode",
			category: "mode",
			type: "select",
			currentValue: currentMode,
			options: [
				{
					value: DEFAULT_MODE_ID,
					name: "Standard",
					description: "Antigravity's standard mode (agy --mode accept-edits)",
				},
				{
					value: PLAN_MODE_ID,
					name: "Plan Mode",
					description:
						"Read-only exploration: agent may only read and search, then returns " +
						"a step-by-step plan without making any changes (agy --mode plan)",
				},
			],
		});

		options.push({
			id: SANDBOX_CONFIG_ID,
			name: "Sandbox",
			category: "security",
			type: "boolean",
			currentValue: session.sandbox ?? false,
			description: "Run in a sandbox with terminal restrictions enabled",
		});

		return options;
	}
}

/** Write a base64 image to a new temp file readable only by the current user.
 *  The extension comes from the client's mimeType, so only plain alphanumerics
 *  are accepted; anything else could escape the temp dir or alter the prompt. */
function writeImage(
	data: string,
	mimeType: unknown,
	imagePaths: string[],
): string {
	const subtype = typeof mimeType === "string" ? mimeType.split("/")[1] : "";
	const ext = subtype && /^[a-z0-9]{1,10}$/i.test(subtype) ? subtype : "png";
	const tmpPath = path.join(
		os.tmpdir(),
		`agy_acp_img_${crypto.randomUUID()}.${ext}`,
	);
	const fd = fs.openSync(tmpPath, "wx", 0o600);
	imagePaths.push(tmpPath);
	try {
		fs.writeFileSync(fd, Buffer.from(data, "base64"));
	} finally {
		fs.closeSync(fd);
	}
	return tmpPath;
}

function escapeAttr(str: string): string {
	return str.replace(/"/g, "&quot;");
}

function isPlainTextPrompt(prompt: unknown): boolean {
	return (
		Array.isArray(prompt) && prompt.every((block) => block?.type === "text")
	);
}

function isSteerablePrompt(prompt: unknown): boolean {
	return (
		Array.isArray(prompt) &&
		prompt.length > 0 &&
		prompt.every((block: unknown) => {
			if (!block || typeof block !== "object" || !("type" in block))
				return false;
			switch (block.type) {
				case "text":
					return "text" in block && typeof block.text === "string";
				case "image":
					return (
						"data" in block &&
						typeof block.data === "string" &&
						block.data.length > 0
					);
				case "resource_link":
					return (
						"uri" in block &&
						typeof block.uri === "string" &&
						block.uri.length > 0
					);
				case "resource": {
					if (
						!("resource" in block) ||
						!block.resource ||
						typeof block.resource !== "object"
					)
						return false;
					const resource = block.resource as Json;
					return stringField(resource, "text", "content").length > 0;
				}
				default:
					return false;
			}
		})
	);
}

/** Flatten an ACP prompt (text / resource / context blocks) into a string. */
function promptText(prompt: unknown, imagePaths: string[]): string {
	const blocks = Array.isArray(prompt) ? prompt : [];
	const parts: string[] = [];
	for (const block of blocks) {
		if (!block || typeof block !== "object") continue;
		const obj = block as Record<string, unknown>;
		const type = obj.type;

		if (type === "text" && typeof obj.text === "string") {
			// Text block — the plain user message content.
			parts.push(`<user_text>\n${obj.text}\n</user_text>`);
		} else if (type === "resource_link") {
			// Resource link — reference by URI; include the link so agy is aware of it.
			const uri = typeof obj.uri === "string" ? obj.uri : "unknown";
			const label =
				typeof obj.title === "string"
					? obj.title
					: typeof obj.name === "string"
						? obj.name
						: uri;
			parts.push(
				`<resource_link uri="${escapeAttr(uri)}" title="${escapeAttr(label)}"/>`,
			);
		} else if (
			type === "resource" &&
			obj.resource &&
			typeof obj.resource === "object"
		) {
			// Embedded resource — inline the text content if present.
			const r = obj.resource as Record<string, unknown>;
			const uri = typeof r.uri === "string" ? r.uri : "unknown";
			const text = stringField(r, "text", "content");
			if (text)
				parts.push(
					`<embedded_resource uri="${escapeAttr(uri)}">\n${text}\n</embedded_resource>`,
				);
		} else if (type === "image" && typeof obj.data === "string") {
			// Image — agy only takes text, so write the image to a private temp
			// file and point the model at it.
			parts.push(
				`\n[User attached an image file. Absolute path: ${writeImage(obj.data, obj.mimeType, imagePaths)}. You must use your view_file tool on this path to see it.]\n`,
			);
		} else if (typeof obj.text === "string") {
			// Fallback: treat any block with a text field as plain text.
			parts.push(`<user_text>\n${obj.text}\n</user_text>`);
		}
	}
	return parts.join("\n\n").trim();
}

function stringField(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const key of keys) {
		if (typeof obj[key] === "string") return obj[key] as string;
	}
	return "";
}

/** Extract raw user text from ACP prompt blocks without XML tag formatting. */
function rawPromptText(prompt: unknown): string {
	const blocks = Array.isArray(prompt) ? prompt : [];
	const parts: string[] = [];
	for (const block of blocks) {
		if (!block || typeof block !== "object") continue;
		const obj = block as Record<string, unknown>;
		if (typeof obj.text === "string") {
			parts.push(obj.text);
		}
	}
	return parts.join("\n").trim();
}

const KNOWN_MODEL_ENUM_IDS: Record<number, string> = {
	1318: "gemini-3.8-flash-high",
	1319: "gemini-3.8-flash-medium",
	1320: "gemini-3.8-flash-low",
	1401: "claude-opus-5-5-medium",
	1437: "gemini-4-carbon-medium",
	1526: "gemini-4-hydrogen-medium",
	1532: "gemini-4-neon-high",
	1533: "gemini-4-neon-medium",
	1535: "gemini-4-neon-xhigh",
};

function decodeObservedModelEnum(metadata: Uint8Array): number | null {
	try {
		const reader = new BinaryReader(metadata);
		while (reader.pos < reader.len) {
			const tag = reader.uint32();
			const field = tag >>> 3;
			const wire = tag & 7;
			if (field === 9 && wire === 2) {
				const sub = new BinaryReader(reader.bytes());
				while (sub.pos < sub.len) {
					const subTag = sub.uint32();
					const subField = subTag >>> 3;
					const subWire = subTag & 7;
					if (subField === 1 && subWire === 0) {
						return Number(sub.int64());
					}
					sub.skip(subWire);
				}
				return null;
			}
			reader.skip(wire);
		}
		return null;
	} catch {
		return null;
	}
}

function readObservedModelFromConversationDb(
	conversationsDir: string,
	conversationId: string,
): string | null {
	const dbPath = path.join(conversationsDir, `${conversationId}.db`);
	if (!fs.existsSync(dbPath)) return null;
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true });
		const row = db
			.query(
				"SELECT metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL ORDER BY idx DESC LIMIT 1",
			)
			.get() as { metadata?: Uint8Array | null } | null;
		if (!row?.metadata) return null;
		const modelEnum = decodeObservedModelEnum(row.metadata);
		return modelEnum !== null ? (KNOWN_MODEL_ENUM_IDS[modelEnum] ?? null) : null;
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {
			// ignore close error
		}
	}
}

function resolveModelSelectionName(
	displayName: string,
	availableModels: readonly DiscoveredModel[] = [],
): string | null {
	const trimmed = displayName.trim();
	if (!trimmed) return null;
	const lower = trimmed.toLowerCase();
	for (const model of availableModels) {
		if (
			model.name.toLowerCase() === lower ||
			model.value.toLowerCase() === lower
		) {
			return model.value;
		}
	}
	const slug = lower
		.replace(/[()]/g, " ")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	return slug || null;
}

/**
 * Read the latest executed model for a conversation, checking in order:
 * 1. Latest PLANNER_RESPONSE.model in transcript.jsonl (when populated)
 * 2. Latest step_type=15 steps.metadata[9].field1 enum in conversations/<id>.db
 * 3. Latest Model Selection display name in transcript.jsonl
 */
export function readObservedTurnModel(
	conversationsDir: string | undefined,
	conversationId: string,
	availableModels: readonly DiscoveredModel[] = [],
): string | null {
	if (!conversationsDir || !conversationId) return null;
	const transcriptPath = path.join(
		path.dirname(conversationsDir),
		"brain",
		conversationId,
		".system_generated",
		"logs",
		"transcript.jsonl",
	);
	let selectionFallback: string | null = null;
	try {
		if (fs.existsSync(transcriptPath)) {
			const lines = fs.readFileSync(transcriptPath, "utf-8").split("\n");
			for (let i = lines.length - 1; i >= 0; i--) {
				const line = lines[i]?.trim();
				if (!line) continue;
				try {
					const entry = JSON.parse(line) as Record<string, unknown>;
					if (
						entry.type === "PLANNER_RESPONSE" &&
						typeof entry.model === "string" &&
						entry.model.trim().length > 0
					) {
						return entry.model.trim();
					}
					if (selectionFallback === null && typeof entry.content === "string") {
						const match = /Model Selection` from .*? to ([^\n]+?)\.(?:\s|$)/.exec(
							entry.content,
						);
						if (match?.[1]) {
							selectionFallback = resolveModelSelectionName(
								match[1],
								availableModels,
							);
						}
					}
				} catch {
					// ignore malformed trailing line
				}
			}
		}
	} catch {
		// fall through to SQLite lookup
	}

	const dbModel = readObservedModelFromConversationDb(
		conversationsDir,
		conversationId,
	);
	if (dbModel !== null) return dbModel;
	return selectionFallback;
}
