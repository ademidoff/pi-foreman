// Configuration, read once from the environment. See .env.example for documentation of every variable.
import { createHash } from "node:crypto";
import { join } from "node:path";

function env(name: string, fallback?: string): string {
	const value = process.env[name]?.trim();
	if (value !== undefined && value !== "") return value;
	if (fallback !== undefined) return fallback;
	throw new Error(`Missing required environment variable ${name}`);
}

function optional(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value === undefined || value === "" ? undefined : value;
}

function positive(name: string, fallback: number): number {
	const value = Number(env(name, String(fallback)));
	if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
	return value;
}

function list(name: string): string[] {
	return (optional(name) ?? "")
		.split(/[,\s]+/)
		.map((item) => item.trim())
		.filter((item) => item !== "");
}

/** "provider/model-id" → { provider, modelId }. The model ID may itself contain slashes (OpenRouter). */
export function parseModel(spec: string): { provider: string; modelId: string } {
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) throw new Error(`Model "${spec}" must look like provider/model-id`);
	return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

const dataDir = env("DATA_DIR", "/data");
const telegramToken = optional("TELEGRAM_BOT_TOKEN");

export const config = {
	dataDir,
	port: positive("PORT", 8080),
	/** Public base URL, e.g. https://foreman.example.com: registers the Telegram webhook and is accepted as Origin. */
	publicUrl: optional("PUBLIC_URL")?.replace(/\/+$/, ""),

	supervisor: {
		model: parseModel(env("SUPERVISOR_MODEL")),
		thinking: optional("SUPERVISOR_THINKING") as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | undefined,
		instructions: optional("SUPERVISOR_INSTRUCTIONS"),
	},

	worker: {
		/** Passed to `pi --model`, e.g. "anthropic/claude-sonnet-4-5" or "openrouter/qwen/qwen3-coder". */
		model: env("WORKER_MODEL"),
		thinking: optional("WORKER_THINKING"),
		maxParallel: Math.floor(positive("MAX_PARALLEL_WORKERS", 3)),
		/** Hard limit for one worker run; the worker is stopped and the assignment reported as failed. */
		timeoutMinutes: positive("WORKER_TIMEOUT_MINUTES", 180),
		/** Extra text appended to every worker's system prompt. */
		instructions: optional("WORKER_INSTRUCTIONS"),
	},

	github: {
		token: optional("GITHUB_TOKEN"),
		/** "owner/repo" or "owner/*" patterns. Empty: any repository the token can reach. */
		allowedRepos: list("ALLOWED_REPOS"),
		gitName: env("GIT_AUTHOR_NAME", "Pi Foreman"),
		gitEmail: env("GIT_AUTHOR_EMAIL", "pi-foreman@users.noreply.github.com"),
		branchPrefix: env("BRANCH_PREFIX", "foreman/"),
	},

	web: {
		password: env("WEB_PASSWORD"),
		/** Secret used to sign session cookies; derived from the password when unset. */
		sessionSecret: env("SESSION_SECRET", createHash("sha256").update(`foreman:${env("WEB_PASSWORD")}`).digest("hex")),
		secureCookies: env("SECURE_COOKIES", "true") !== "false",
	},

	docker: {
		/** Image for worker and sandbox containers: this image, or one built FROM it with more toolchains. */
		workerImage: env("WORKER_IMAGE", "pi-foreman:latest"),
		/** Pi CLI inside the worker image. */
		piCli: env("WORKER_PI_CLI", "/app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
		network: env("WORKER_NETWORK", "foreman-workers"),
		memory: env("WORKER_MEMORY", "4g"),
		cpus: env("WORKER_CPUS", "2"),
		pidsLimit: Math.floor(positive("WORKER_PIDS_LIMIT", 1024)),
		/** DATA_DIR as the Docker daemon (the host) sees it, for bind mounts into worker containers. */
		hostDataDir: env("HOST_DATA_DIR", dataDir),
		/** Extra variables passed to workers (all *_API_KEY / *_BASE_URL variables are passed automatically). */
		passEnv: list("WORKER_ENV"),
	},

	telegram: telegramToken === undefined
		? undefined
		: {
				token: telegramToken,
				/** "webhook" (needs PUBLIC_URL reachable by Telegram) or "polling" (outbound getUpdates only). */
				mode: (env("TELEGRAM_MODE", "webhook") === "polling" ? "polling" : "webhook") as "webhook" | "polling",
				/** Numeric Telegram user IDs allowed to talk to the bot. Answers are sent to these private chats. */
				allowedUsers: list("TELEGRAM_ALLOWED_USERS").map(Number).filter(Number.isFinite),
				/** Checked against X-Telegram-Bot-Api-Secret-Token; derived from the bot token when unset. */
				webhookSecret: env(
					"TELEGRAM_WEBHOOK_SECRET",
					createHash("sha256").update(`webhook:${telegramToken}`).digest("hex").slice(0, 48),
				),
			},

	paths: {
		database: join(dataDir, "foreman.sqlite"),
		/** Bare mirrors of the GitHub repositories; only the supervisor touches them. */
		repos: join(dataDir, "repos"),
		/** One directory per assignment (workspace + Pi config/session), the only thing its containers mount. */
		workers: join(dataDir, "workers"),
		logs: join(dataDir, "logs"),
		/** Template of the workers' Pi config (settings.json, skills, extensions, auth.json), copied per assignment. */
		piAgentDir: join(dataDir, "pi-agent"),
	},
};

export type Config = typeof config;

/** Environment variables a worker (or any process the supervisor's tools run) must never see. */
export const SECRET_ENV = [
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"TELEGRAM_BOT_TOKEN",
	"TELEGRAM_WEBHOOK_SECRET",
	"WEB_PASSWORD",
	"SESSION_SECRET",
];

export function scrubbedEnv(extra: Record<string, string> = {}): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !SECRET_ENV.includes(key)) result[key] = value;
	}
	return { ...result, ...extra };
}
