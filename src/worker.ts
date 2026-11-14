// One Pi coding agent worker: a `pi --mode rpc` subprocess working in an assignment's worktree.
// Its session is persisted under DATA_DIR/pi-sessions with the assignment ID as session ID, so after a restart the
// worker reopens the same session and remembers everything it did.
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config, scrubbedEnv } from "./config.ts";
import { shortError } from "./view.ts";

const PI_CLI = join(
	dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
	"bundle",
	"cli.js",
);

export const WORKER_GUIDELINES = `You are a worker agent supervised by "Pi Foreman", an automated coordinator.
You work alone and unattended in a git worktree on a dedicated branch; nobody can answer questions mid-task, so make
reasonable decisions and note them. Rules:
- Stay inside the current working directory.
- Commit your work with clear commit messages as you go (git add/commit). Never push, never change remotes or branches.
- Run the project's tests/linters when they exist and fix what you broke.
- Finish with a concise final report: what you changed, how you verified it, open questions or risks.`;

/** Live workers by assignment ID, so tools can steer them. */
export const liveWorkers = new Map<string, Worker>();

/** Emits "line" (assignmentId, line) for every log line, for live views. */
export const workerLogs = new EventEmitter();
workerLogs.setMaxListeners(100);

export function logPath(assignmentId: string): string {
	return join(config.paths.logs, `${assignmentId}.log`);
}

export async function appendLog(assignmentId: string, line: string): Promise<void> {
	const stamped = `[${new Date().toISOString().slice(11, 19)}] ${line}`;
	await mkdir(config.paths.logs, { recursive: true });
	await appendFile(logPath(assignmentId), `${stamped}\n`);
	workerLogs.emit("line", assignmentId, stamped);
}

export async function readLogTail(assignmentId: string, maxBytes = 64 * 1024): Promise<string> {
	try {
		const info = await stat(logPath(assignmentId));
		const text = await readFile(logPath(assignmentId), "utf8");
		return info.size > maxBytes ? `…\n${text.slice(-maxBytes)}` : text;
	} catch {
		return "";
	}
}

export type WorkerResult = {
	aborted: boolean;
	finalText: string;
	cost?: number;
	error?: string;
};

type Pending = { resolve: (data: any) => void; reject: (error: Error) => void };

export class Worker {
	readonly assignmentId: string;
	readonly cwd: string;
	readonly model: string;
	readonly thinking: string | undefined;
	#child: ChildProcess | undefined;
	#pending = new Map<string, Pending>();
	#nextId = 0;
	#settledWaiters: Array<(aborted: boolean) => void> = [];
	#exitWaiters: Array<(error: Error) => void> = [];
	#stderr = "";
	#exited = false;
	#text = "";
	/** Set when the newest assistant message ended in a model error. */
	#lastError: string | undefined;

	constructor(options: { assignmentId: string; cwd: string; model?: string; thinking?: string }) {
		this.assignmentId = options.assignmentId;
		this.cwd = options.cwd;
		this.model = options.model ?? config.worker.model;
		this.thinking = options.thinking ?? config.worker.thinking;
	}

	get running(): boolean {
		return this.#child !== undefined && !this.#exited;
	}

	async start(): Promise<void> {
		await mkdir(config.paths.piSessions, { recursive: true });
		await mkdir(config.paths.piAgentDir, { recursive: true });
		const guidelines = [WORKER_GUIDELINES, config.worker.instructions].filter(Boolean).join("\n\n");
		const args = [
			PI_CLI,
			"--mode",
			"rpc",
			"--session-dir",
			config.paths.piSessions,
			"--session-id",
			this.assignmentId,
			"--name",
			`foreman ${this.assignmentId}`,
			"--model",
			this.model,
			"--no-approve",
			"--append-system-prompt",
			guidelines,
		];
		if (this.thinking !== undefined) args.push("--thinking", this.thinking);

		const child = spawn(process.execPath, args, {
			cwd: this.cwd,
			env: scrubbedEnv({
				PI_CODING_AGENT_DIR: config.paths.piAgentDir,
				PI_SKIP_VERSION_CHECK: "1",
				GIT_TERMINAL_PROMPT: "0",
				GIT_AUTHOR_NAME: config.github.gitName,
				GIT_AUTHOR_EMAIL: config.github.gitEmail,
				GIT_COMMITTER_NAME: config.github.gitName,
				GIT_COMMITTER_EMAIL: config.github.gitEmail,
			}),
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.#child = child;
		child.stderr!.on("data", (chunk: Buffer) => {
			this.#stderr = (this.#stderr + chunk.toString()).slice(-8000);
		});
		// Strict JSONL framing: split on LF only (not U+2028/U+2029 like readline would).
		let buffer = "";
		child.stdout!.setEncoding("utf8");
		child.stdout!.on("data", (chunk: string) => {
			buffer += chunk;
			let newline: number;
			while ((newline = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, newline).replace(/\r$/, "");
				buffer = buffer.slice(newline + 1);
				if (line.trim() !== "") this.#handleLine(line);
			}
		});
		const onGone = (error: Error) => {
			if (this.#exited) return;
			this.#exited = true;
			for (const pending of this.#pending.values()) pending.reject(error);
			this.#pending.clear();
			for (const waiter of this.#exitWaiters.splice(0)) waiter(error);
		};
		child.on("exit", (code, signal) =>
			onGone(new Error(`Worker process exited (code ${code ?? "none"}, signal ${signal ?? "none"}). ${this.#stderr.trim().slice(-2000)}`)),
		);
		child.on("error", (error) => onGone(new Error(`Worker process failed: ${error.message}`)));
		child.stdin!.on("error", () => {});
		liveWorkers.set(this.assignmentId, this);
		// Fail fast on a bad model or missing credentials.
		await this.request({ type: "get_state" });
	}

	/** One RPC command. Rejects when the worker exits or does not answer within `timeoutMs`. */
	request(command: Record<string, unknown>, timeoutMs = 60_000): Promise<any> {
		if (!this.running) return Promise.reject(new Error("Worker is not running"));
		const id = `req-${++this.#nextId}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`Worker did not answer ${String(command.type)} within ${timeoutMs / 1000}s`));
			}, timeoutMs);
			const done = <T>(fn: (value: T) => void) => (value: T) => {
				clearTimeout(timer);
				fn(value);
			};
			this.#pending.set(id, { resolve: done(resolve), reject: done(reject) });
			this.#child!.stdin!.write(`${JSON.stringify({ ...command, id })}\n`);
		});
	}

	#send(record: Record<string, unknown>): void {
		if (this.running) this.#child!.stdin!.write(`${JSON.stringify(record)}\n`);
	}

	#handleLine(line: string): void {
		let record: any;
		try {
			record = JSON.parse(line);
		} catch {
			return;
		}
		if (record.type === "response" && typeof record.id === "string" && this.#pending.has(record.id)) {
			const pending = this.#pending.get(record.id)!;
			this.#pending.delete(record.id);
			if (record.success) pending.resolve(record.data);
			else pending.reject(new Error(`${record.command}: ${record.error}`));
			return;
		}
		this.#handleEvent(record);
	}

	#log(line: string): void {
		void appendLog(this.assignmentId, line).catch(() => {});
	}

	#handleEvent(event: any): void {
		switch (event.type) {
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (update?.type === "text_delta") this.#text += update.delta;
				break;
			}
			case "message_end": {
				if (event.message?.role === "assistant") {
					const text = this.#text.trim();
					if (text !== "") this.#log(`💬 ${text}`);
					this.#text = "";
					if (event.message.stopReason === "error") {
						this.#lastError = shortError(event.message.errorMessage ?? "model error");
						this.#log(`⚠️ model error: ${this.#lastError}`);
					} else {
						this.#lastError = undefined;
					}
				}
				break;
			}
			case "tool_execution_start":
				this.#log(`🔧 ${event.toolName} ${summarizeArgs(event.args)}`);
				break;
			case "tool_execution_end":
				if (event.isError) this.#log(`   ✗ ${event.toolName} failed: ${resultText(event.result).slice(0, 300)}`);
				break;
			case "auto_retry_start":
			case "compaction_start":
				this.#log(`… ${event.type.replace(/_/g, " ")}`);
				break;
			case "agent_settled":
				for (const waiter of this.#settledWaiters.splice(0)) waiter(event.aborted === true);
				break;
			case "extension_ui_request":
				// Nobody is there to answer dialogs: dismiss them so the worker never blocks.
				if (["select", "confirm", "input", "editor"].includes(event.method)) {
					this.#log(`⚠️ dismissed extension dialog: ${event.title ?? event.method}`);
					this.#send({ type: "extension_ui_response", id: event.id, cancelled: true });
				}
				break;
		}
	}

	/** Prompt the worker and wait until it settles (will not continue on its own). */
	async run(message: string, signal: AbortSignal, timeoutMs: number): Promise<WorkerResult> {
		this.#lastError = undefined;
		this.#log(`▶ ${message.length > 500 ? `${message.slice(0, 500)}…` : message}`);
		let onSettled!: (aborted: boolean) => void;
		let onExit!: (error: Error) => void;
		const settled = new Promise<boolean>((resolve) => {
			onSettled = resolve;
			this.#settledWaiters.push(resolve);
		});
		const exited = new Promise<never>((_, reject) => {
			onExit = reject;
			this.#exitWaiters.push(reject);
		});
		exited.catch(() => {});
		let timer: NodeJS.Timeout | undefined;
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		const aborted = new Promise<"abort">((resolve) => {
			if (signal.aborted) resolve("abort");
			signal.addEventListener("abort", () => resolve("abort"), { once: true });
		});
		try {
			const response = await this.request({ type: "prompt", message });
			if (response?.disposition === "handled") return { aborted: false, finalText: "" };
			const outcome = await Promise.race([settled, exited, timedOut, aborted]);
			if (outcome === "abort") {
				await this.request({ type: "abort" }, 10_000).catch(() => {});
				return { aborted: true, finalText: "" };
			}
			if (outcome === "timeout") {
				await this.request({ type: "abort" }, 10_000).catch(() => {});
				this.#log(`⏱ stopped after ${Math.round(timeoutMs / 60000)} minutes`);
				return { aborted: true, finalText: await this.lastText(), error: "timed out" };
			}
			const finalText = await this.lastText();
			const stats = await this.request({ type: "get_session_stats" }).catch(() => undefined);
			this.#log(outcome ? "■ worker run aborted" : "■ worker settled");
			return {
				aborted: outcome,
				finalText,
				cost: typeof stats?.cost === "number" ? stats.cost : undefined,
				...(this.#lastError === undefined ? {} : { error: `worker stopped on a model error: ${this.#lastError}` }),
			};
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			this.#log(`⚠️ ${text}`);
			return { aborted: false, finalText: "", error: text };
		} finally {
			clearTimeout(timer);
			this.#settledWaiters = this.#settledWaiters.filter((waiter) => waiter !== onSettled);
			this.#exitWaiters = this.#exitWaiters.filter((waiter) => waiter !== onExit);
		}
	}

	async lastText(): Promise<string> {
		const data = await this.request({ type: "get_last_assistant_text" }).catch(() => undefined);
		return typeof data?.text === "string" ? data.text : "";
	}

	async steer(message: string): Promise<void> {
		this.#log(`↪ steer: ${message}`);
		await this.request({ type: "steer", message });
	}

	/** Orderly shutdown: close stdin, then SIGTERM, then SIGKILL. */
	async stop(): Promise<void> {
		if (liveWorkers.get(this.assignmentId) === this) liveWorkers.delete(this.assignmentId);
		const child = this.#child;
		if (child === undefined || this.#exited) return;
		const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		child.stdin!.end();
		child.kill("SIGTERM");
		const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
		await exit;
		clearTimeout(killer);
	}
}

function summarizeArgs(args: unknown): string {
	if (args === null || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	const main = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.query;
	const text = typeof main === "string" ? main : JSON.stringify(args);
	return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function resultText(result: any): string {
	const content = result?.content;
	if (!Array.isArray(content)) return typeof result === "string" ? result : "";
	return content.map((part: any) => (part.type === "text" ? part.text : "")).join("");
}

/** Limits how many workers run at once. Waiters are released in FIFO order. */
export class Slots {
	#free: number;
	#queue: Array<() => void> = [];

	constructor(size: number) {
		this.#free = Math.max(1, size);
	}

	async acquire(signal: AbortSignal): Promise<() => void> {
		if (signal.aborted) throw new Error("aborted while waiting for a worker slot");
		if (this.#free > 0) {
			this.#free--;
		} else {
			await new Promise<void>((resolve, reject) => {
				const grant = () => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				};
				const onAbort = () => {
					this.#queue = this.#queue.filter((entry) => entry !== grant);
					reject(new Error("aborted while waiting for a worker slot"));
				};
				this.#queue.push(grant);
				signal.addEventListener("abort", onAbort, { once: true });
			});
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = this.#queue.shift();
			if (next) next();
			else this.#free++;
		};
	}
}

export const workerSlots = new Slots(config.worker.maxParallel);
