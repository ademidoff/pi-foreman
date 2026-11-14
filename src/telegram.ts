// Telegram: in "webhook" mode updates arrive at POST /webhook/telegram (registered with setWebhook at startup,
// authenticated with Telegram's secret_token header); in "polling" mode they are fetched with long-polling getUpdates.
// Messages from allowed users go to the supervisor's conversation; every assistant answer in that conversation is
// sent to the allowed users' private chats, whether the question came from Telegram or the web. Forwarding progress is durable, so a restart neither drops nor repeats answers.
import { timingSafeEqual } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, defineDoc, type Harness } from "@earendil-works/pi-durable";
import { type Assignment, AssignmentsDoc } from "./assignments.ts";
import { config } from "./config.ts";
import { assistantText } from "./view.ts";

const context = BACKGROUND_CONTEXT;
export const TELEGRAM_WEBHOOK_PATH = "/webhook/telegram";

const TelegramDoc = defineDoc<{ lastForwarded: number; offset: number }>({
	kind: "foreman.telegram",
	version: 1,
	scope: "session",
	initial: () => ({ lastForwarded: -1, offset: 0 }),
	checkpointWhen: () => false,
});

type Tg = NonNullable<typeof config.telegram>;

async function call(tg: Tg, method: string, body: Record<string, unknown>): Promise<any> {
	const response = await fetch(`https://api.telegram.org/bot${tg.token}/${method}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = (await response.json().catch(() => ({}))) as any;
	if (!data.ok) throw new Error(`Telegram ${method}: ${data.description ?? response.status}`);
	return data.result;
}

function chunks(text: string, size = 4000): string[] {
	const parts: string[] = [];
	let rest = text;
	while (rest.length > size) {
		let cut = rest.lastIndexOf("\n", size);
		if (cut < size / 2) cut = size;
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut).replace(/^\n/, "");
	}
	if (rest.trim() !== "") parts.push(rest);
	return parts;
}

export class TelegramBridge {
	readonly #tg: Tg;
	readonly #harness: Harness;
	readonly #root: Conversation;
	#queue: Promise<void> = Promise.resolve();

	constructor(tg: Tg, harness: Harness, root: Conversation) {
		this.#tg = tg;
		this.#harness = harness;
		this.#root = root;
	}

	async start(): Promise<void> {
		if (this.#tg.allowedUsers.length === 0) console.warn("telegram: TELEGRAM_ALLOWED_USERS is empty; nobody can use the bot");
		if (this.#tg.mode === "polling") {
			await call(this.#tg, "deleteWebhook", {}).catch((error) => console.error(`telegram: ${error.message}`));
			void this.#poll();
		} else if (config.publicUrl === undefined) {
			console.warn("telegram: PUBLIC_URL is not set; webhook not registered");
		} else {
			await call(this.#tg, "setWebhook", {
				url: `${config.publicUrl}${TELEGRAM_WEBHOOK_PATH}`,
				secret_token: this.#tg.webhookSecret,
				allowed_updates: ["message"],
				max_connections: 5,
			}).then(
				() => console.log(`telegram: webhook set to ${config.publicUrl}${TELEGRAM_WEBHOOK_PATH}`),
				(error) => console.error(`telegram: setWebhook failed: ${error.message}`),
			);
			await call(this.#tg, "setMyCommands", {
				commands: [
					{ command: "status", description: "List assignments" },
					{ command: "stop", description: "Stop the supervisor's current answer" },
				],
			}).catch(() => {});
		}
		await this.#forwardAnswers();
	}

	get mode(): "webhook" | "polling" {
		return this.#tg.mode;
	}

	/** Long polling: one request held open up to 50 s, so an idle bot costs about one request a minute. */
	async #poll(): Promise<void> {
		let offset = (await this.#harness.snapshot(TelegramDoc, context))?.offset ?? 0;
		console.log("telegram: long polling");
		for (;;) {
			try {
				const updates: any[] = await call(this.#tg, "getUpdates", { offset, timeout: 50, allowed_updates: ["message"] });
				for (const update of updates) {
					await this.handleUpdate(update);
					offset = update.update_id + 1;
				}
				if (updates.length > 0) {
					const next = offset;
					await this.#harness.commit(async (tx) => {
						(await tx.doc(TelegramDoc)).offset = next;
					}, context);
				}
			} catch (error) {
				console.error(`telegram: getUpdates failed: ${error instanceof Error ? error.message : error}`);
				await new Promise((resolve) => setTimeout(resolve, 5_000));
			}
		}
	}

	/** Verifies the secret header. Returns false for requests that are not from Telegram. */
	authentic(header: string | undefined): boolean {
		if (header === undefined) return false;
		const a = Buffer.from(header);
		const b = Buffer.from(this.#tg.webhookSecret);
		return a.length === b.length && timingSafeEqual(a, b);
	}

	/** Handles one webhook update. Errors are logged, never thrown: Telegram would retry the update. */
	async handleUpdate(update: any): Promise<void> {
		const message = update?.message;
		const textIn: unknown = message?.text ?? message?.caption;
		const userId = message?.from?.id;
		const chatId = message?.chat?.id;
		if (typeof textIn !== "string" || typeof chatId !== "number") return;
		if (!this.#tg.allowedUsers.includes(userId)) {
			await this.#send(chatId, `Not authorized. Your Telegram user ID is ${userId}.`).catch(() => {});
			return;
		}
		try {
			const text = textIn.trim();
			if (text === "/start" || text === "/help") {
				await this.#send(chatId, "Pi Foreman is listening. Send coding requests; /status lists assignments, /stop interrupts.");
			} else if (text === "/status") {
				await this.#send(chatId, await this.#status());
			} else if (text === "/stop") {
				await this.#root.abort(context);
				await this.#send(chatId, "Stopped. Background assignments keep running; ask me to abort one if needed.");
			} else {
				await call(this.#tg, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
				// update_id as request ID: a redelivered update is admitted once.
				await this.#root.submit({ type: "input", content: text, requestId: `telegram:${update.update_id}` }, context);
			}
		} catch (error) {
			console.error("telegram: update failed:", error);
			await this.#send(chatId, `Error: ${error instanceof Error ? error.message : String(error)}`).catch(() => {});
		}
	}

	async #status(): Promise<string> {
		const doc = await this.#harness.snapshot(AssignmentsDoc, context);
		const items = Object.values(doc?.items ?? {}) as Assignment[];
		const open = items.filter((a) => !["closed", "aborted"].includes(a.status)).slice(-20);
		if (open.length === 0) return "No open assignments.";
		return open.map((a) => `${a.id} [${a.status}] ${a.title}\n  ${a.repo}${a.prUrl ? `\n  ${a.prUrl}` : ""}`).join("\n");
	}

	async #send(chatId: number, text: string): Promise<void> {
		for (const part of chunks(text)) {
			await call(this.#tg, "sendMessage", { chat_id: chatId, text: part, link_preview_options: { is_disabled: true } });
		}
	}

	async #forwardAnswers(): Promise<void> {
		const watch = await this.#root.watch(context, { min: 20, max: 60 });
		let state = await this.#harness.snapshot(TelegramDoc, context);
		if (state === undefined || state.lastForwarded < 0) {
			// First start: do not replay history.
			const newest = (watch.value.entries.at(-1)?.id as unknown as number | undefined) ?? 0;
			await this.#harness.commit(async (tx) => {
				(await tx.doc(TelegramDoc)).lastForwarded = newest;
			}, context);
			state = { lastForwarded: newest, offset: state?.offset ?? 0 };
		}
		let last = state.lastForwarded;
		const process = (entries: readonly any[]) => {
			const fresh = entries.filter((entry) => (entry.id as number) > last);
			if (fresh.length === 0) return;
			last = fresh.at(-1).id as number;
			const texts = fresh.map(assistantText).filter((text): text is string => text !== undefined && text !== "");
			const upTo = last;
			this.#queue = this.#queue.then(async () => {
				for (const text of texts) {
					for (const user of this.#tg.allowedUsers) {
						await this.#send(user, text).catch((error) => console.error("telegram: send failed:", error.message));
					}
				}
				await this.#harness
					.commit(async (tx) => {
						(await tx.doc(TelegramDoc)).lastForwarded = upTo;
					}, context)
					.catch(() => {});
			});
		};
		process(watch.value.entries);
		watch.start(async (call) => {
			if (call.kind === "value") process(call.value.entries);
		});
	}
}
