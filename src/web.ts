// HTTP server: the web UI (single-user password login), its JSON/SSE API, and the /webhook/* namespace.
// Meant to run behind an existing reverse proxy that terminates TLS for the public domain (PUBLIC_URL).
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, EntryId, Harness } from "@earendil-works/pi-durable";
import { type Assignment, AssignmentsDoc, host } from "./assignments.ts";
import { config } from "./config.ts";
import { TELEGRAM_WEBHOOK_PATH, type TelegramBridge } from "./telegram.ts";
import { toChatState, toItem } from "./view.ts";
import { liveWorkers, readLogTail, workerLogs } from "./worker.ts";

const context = BACKGROUND_CONTEXT;
const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const COOKIE = "foreman_session";
const SESSION_DAYS = 30;

// ─── Auth ────────────────────────────────────────────────────────────────────

function sign(value: string): string {
	return createHmac("sha256", config.web.sessionSecret).update(value).digest("base64url");
}

function sessionCookie(): string {
	const expires = Date.now() + SESSION_DAYS * 86_400_000;
	const value = `${expires}.${sign(String(expires))}`;
	return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86_400}${config.web.secureCookies ? "; Secure" : ""}`;
}

function authenticated(req: IncomingMessage): boolean {
	const cookie = (req.headers.cookie ?? "")
		.split(";")
		.map((part) => part.trim())
		.find((part) => part.startsWith(`${COOKIE}=`));
	if (cookie === undefined) return false;
	const [expires, signature] = cookie.slice(COOKIE.length + 1).split(".");
	if (!expires || !signature || Number(expires) < Date.now()) return false;
	const expected = Buffer.from(sign(expires));
	const actual = Buffer.from(signature);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function passwordMatches(candidate: string): boolean {
	const a = Buffer.from(sign(`pw:${candidate}`));
	const b = Buffer.from(sign(`pw:${config.web.password}`));
	return timingSafeEqual(a, b);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function body(req: IncomingMessage, limit = 1024 * 1024): Promise<string> {
	let size = 0;
	const parts: Buffer[] = [];
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > limit) throw new Error("Request body too large");
		parts.push(chunk as Buffer);
	}
	return Buffer.concat(parts).toString("utf8");
}

async function json(req: IncomingMessage): Promise<any> {
	const text = await body(req);
	return text === "" ? {} : JSON.parse(text);
}

function send(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void {
	const payload = typeof data === "string" ? data : JSON.stringify(data);
	res.writeHead(status, {
		"Content-Type": typeof data === "string" ? "text/plain; charset=utf-8" : "application/json",
		"Cache-Control": "no-store",
		...headers,
	});
	res.end(payload);
}

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
};

async function sendFile(res: ServerResponse, name: string): Promise<void> {
	try {
		const data = await readFile(join(PUBLIC_DIR, name));
		res.writeHead(200, {
			"Content-Type": TYPES[extname(name)] ?? "application/octet-stream",
			"Cache-Control": "no-cache",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
		});
		res.end(data);
	} catch {
		send(res, 404, "Not found");
	}
}

/** Server-sent events stream. Disables proxy buffering for nginx (X-Accel-Buffering). */
function sse(req: IncomingMessage, res: ServerResponse): (event: string, data: unknown) => void {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-store",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	res.write(": connected\n\n");
	const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
	req.on("close", () => clearInterval(ping));
	return (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ─── Live state shared by all browser tabs ───────────────────────────────────

type Client = (event: string, data: unknown) => void;

class Broadcast {
	readonly clients = new Set<Client>();
	chat: unknown = { items: [], busy: false, runningTools: [], queued: 0, hasEarlier: false };
	assignments: Assignment[] = [];
	#harness: Harness;
	#root: Conversation;
	#timer: NodeJS.Timeout | undefined;
	#pendingView: Parameters<typeof toChatState>[0] | undefined;

	constructor(harness: Harness, root: Conversation) {
		this.#harness = harness;
		this.#root = root;
	}

	async start(): Promise<void> {
		const watch = await this.#root.watch(context, { min: 100, max: 200 });
		this.chat = toChatState(watch.value);
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			// Streaming partials commit often; coalesce to ~10 updates per second.
			this.#pendingView = call.value;
			this.#timer ??= setTimeout(() => {
				this.#timer = undefined;
				this.chat = toChatState(this.#pendingView!);
				this.emit("chat", this.chat);
			}, 100);
		});
		host.onAssignmentsChanged = () => void this.refreshAssignments();
		await this.refreshAssignments();
		// Status of live workers changes without document commits in a few edge cases; refresh now and then.
		setInterval(() => void this.refreshAssignments(), 10_000).unref();
	}

	async refreshAssignments(): Promise<void> {
		const doc = await this.#harness.snapshot(AssignmentsDoc, context).catch(() => undefined);
		const items = (Object.values(doc?.items ?? {}) as Assignment[]).sort((a, b) => b.createdAt - a.createdAt);
		const next = items.map((a) => ({ ...a, live: liveWorkers.get(a.id)?.running === true }));
		if (JSON.stringify(next) === JSON.stringify(this.assignments)) return;
		this.assignments = next;
		this.emit("assignments", this.assignments);
	}

	emit(event: string, data: unknown): void {
		for (const client of this.clients) client(event, data);
	}
}

// ─── Server ──────────────────────────────────────────────────────────────────

export async function startWeb(harness: Harness, root: Conversation, telegram: TelegramBridge | undefined): Promise<void> {
	const live = new Broadcast(harness, root);
	await live.start();
	let failedLogins = 0;
	let loginQueue: Promise<boolean> = Promise.resolve(true);

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const path = url.pathname;
		try {
			// Public endpoints.
			if (path === "/healthz") return send(res, 200, { ok: true });
			if (path === TELEGRAM_WEBHOOK_PATH && req.method === "POST") {
				if (telegram === undefined || telegram.mode !== "webhook") return send(res, 404, "Telegram webhook is not enabled");
				const secret = req.headers["x-telegram-bot-api-secret-token"];
				if (!telegram.authentic(typeof secret === "string" ? secret : undefined)) return send(res, 401, "Unauthorized");
				const update = await json(req);
				send(res, 200, { ok: true });
				void telegram.handleUpdate(update);
				return;
			}
			if (path.startsWith("/webhook/")) return send(res, 404, "Unknown webhook");
			if (path === "/login" && req.method === "GET") return sendFile(res, "login.html");
			if (path === "/style.css" || path === "/login.js") return sendFile(res, path.slice(1));
			if (path === "/api/login" && req.method === "POST") {
				const { password } = await json(req);
				// Attempts are checked one at a time, and each failure delays the next, so guesses cannot run in parallel.
				const attempt = loginQueue.then(async () => {
					if (typeof password === "string" && passwordMatches(password)) {
						failedLogins = 0;
						return true;
					}
					failedLogins++;
					await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 500 * 2 ** Math.min(failedLogins, 6))));
					return false;
				});
				loginQueue = attempt.catch(() => false);
				if (await attempt) return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie() });
				return send(res, 401, { error: "Wrong password" });
			}

			if (!authenticated(req)) {
				if (path.startsWith("/api/")) return send(res, 401, { error: "Not logged in" });
				res.writeHead(302, { Location: "/login" });
				return res.end();
			}

			// Same-origin check for state-changing requests (cookies are SameSite=Strict as well).
			if (req.method === "POST") {
				const origin = req.headers.origin;
				const allowed = [req.headers.host, req.headers["x-forwarded-host"], config.publicUrl && new URL(config.publicUrl).host];
				if (origin !== undefined && !allowed.includes(new URL(origin).host)) return send(res, 403, { error: "Bad origin" });
			}

			if (path === "/" || path === "/index.html") return sendFile(res, "index.html");
			if (path === "/app.js") return sendFile(res, "app.js");
			if (path === "/api/logout" && req.method === "POST") {
				return send(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0` });
			}
			if (path === "/api/events") {
				const push = sse(req, res);
				push("chat", live.chat);
				push("assignments", live.assignments);
				live.clients.add(push);
				req.on("close", () => live.clients.delete(push));
				return;
			}
			if (path === "/api/message" && req.method === "POST") {
				const { text, mode } = await json(req);
				if (typeof text !== "string" || text.trim() === "") return send(res, 400, { error: "Empty message" });
				const submission = await root.submit(
					{ type: "input", content: text.trim(), whenBusy: mode === "steer" ? "steer" : "followUp" },
					context,
				);
				return send(res, 200, { id: submission.id });
			}
			if (path === "/api/stop" && req.method === "POST") {
				await root.abort(context);
				return send(res, 200, { ok: true });
			}
			if (path === "/api/entries" && req.method === "GET") {
				const before = Number(url.searchParams.get("before"));
				if (!Number.isFinite(before)) return send(res, 400, { error: "before is required" });
				const page = await root.entries({ maxEntryId: (before - 1) as unknown as EntryId, order: "descending" }, 50, undefined, context);
				const items = [...page.items].reverse().map(toItem).filter((item) => item !== undefined);
				return send(res, 200, { items, hasEarlier: page.next !== undefined });
			}
			const assignment = /^\/api\/assignments\/([a-z0-9]+)\/(log|stream|abort)$/.exec(path);
			if (assignment !== null) {
				const [, id, action] = assignment as unknown as [string, string, string];
				if (action === "log") return send(res, 200, await readLogTail(id, 256 * 1024));
				if (action === "abort" && req.method === "POST") {
					const a = live.assignments.find((item) => item.id === id);
					if (a === undefined) return send(res, 404, { error: "No such assignment" });
					return send(res, 200, { result: await harness.abortTask(a.taskId as never, context) });
				}
				if (action === "stream") {
					const push = sse(req, res);
					push("tail", await readLogTail(id));
					const onLine = (assignmentId: string, line: string) => {
						if (assignmentId === id) push("line", line);
					};
					workerLogs.on("line", onLine);
					req.on("close", () => workerLogs.off("line", onLine));
					return;
				}
			}
			return send(res, 404, { error: "Not found" });
		} catch (error) {
			console.error(`${req.method} ${path}:`, error);
			if (!res.headersSent) send(res, 500, { error: error instanceof Error ? error.message : String(error) });
			else res.end();
		}
	});
	server.requestTimeout = 0; // SSE streams are long-lived.
	await new Promise<void>((resolve) => server.listen(config.port, resolve));
	console.log(`web: listening on :${config.port}`);
}
