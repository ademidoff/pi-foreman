// Turns the durable conversation view into a small JSON shape for the web UI and Telegram.
import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";

export type ChatItem =
	| { id: number; role: "user"; text: string; report: boolean }
	| { id: number; role: "assistant"; text: string; tools: { name: string; summary: string }[]; error?: string }
	| { id: number; role: "tool"; name: string; text: string; isError: boolean }
	| { id: number; role: "note"; text: string };

export type ChatState = {
	items: ChatItem[];
	hasEarlier: boolean;
	busy: boolean;
	streaming?: string;
	runningTools: string[];
	retry?: string;
	failure?: string;
	queued: number;
};

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: any) => (part?.type === "text" ? part.text : part?.type === "image" ? "[image]" : ""))
		.join("");
}

function argSummary(args: any): string {
	if (args === null || typeof args !== "object") return "";
	if (typeof args.command === "string") return args.command;
	if (typeof args.path === "string") return args.path;
	if (typeof args.id === "string" && typeof args.message === "string") return `${args.id}: ${args.message}`;
	if (typeof args.title === "string") return `${args.repo ?? ""} ${args.title}`.trim();
	if (typeof args.id === "string") return args.id;
	const json = JSON.stringify(args);
	return json === "{}" ? "" : json;
}

/** Provider errors arrive as nested JSON; pull out the innermost message and keep it short. */
export function shortError(raw: unknown, max = 400): string {
	let text = String(raw ?? "");
	for (let i = 0; i < 4; i++) {
		try {
			const parsed = JSON.parse(text);
			const inner = parsed?.error?.message ?? parsed?.message;
			if (typeof inner !== "string") break;
			text = inner;
		} catch {
			break;
		}
	}
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Text of an assistant entry for Telegram: its answer, or a short error notice. */
export function assistantText(entry: EntryRecord): string | undefined {
	const message: any = entry.model?.[0];
	if (message?.role !== "assistant") return undefined;
	const text = contentText(message.content).trim();
	if (text === "" && message.stopReason === "error") return `⚠️ ${shortError(message.errorMessage)}`;
	return text;
}

export function toItem(entry: EntryRecord): ChatItem | undefined {
	const message: any = entry.model?.[0];
	const id = entry.id as unknown as number;
	if (entry.kind === "pi.reset") return { id, role: "note", text: "Context reset" };
	if (entry.kind === "pi.compaction") return { id, role: "note", text: "Earlier conversation was summarized" };
	if (message === undefined) return undefined;
	switch (message.role) {
		case "user": {
			const text = contentText(message.content);
			return { id, role: "user", text, report: text.startsWith("[assignment ") };
		}
		case "assistant": {
			const tools = (message.content ?? [])
				.filter((part: any) => part.type === "toolCall")
				.map((part: any) => ({ name: part.name, summary: argSummary(part.arguments).slice(0, 300) }));
			return {
				id,
				role: "assistant",
				text: contentText(message.content),
				tools,
				...(message.stopReason === "error" || message.stopReason === "aborted"
					? { error: shortError(message.errorMessage ?? message.stopReason) }
					: {}),
			};
		}
		case "toolResult": {
			const text = contentText(message.content);
			return {
				id,
				role: "tool",
				name: message.toolName ?? "tool",
				text: text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text,
				isError: message.isError === true,
			};
		}
		default:
			return undefined;
	}
}

export function toChatState(view: ConversationView, earlier: EntryRecord[] = []): ChatState {
	const live = (view.docs["pi.live"] ?? {}) as LiveState;
	const inbox = view.docs["pi.inbox"] as { items?: unknown[] } | undefined;
	const items = [...earlier, ...view.entries].map(toItem).filter((item): item is ChatItem => item !== undefined);
	const partial = live.generation?.message as any;
	return {
		items,
		hasEarlier: view.before !== undefined,
		busy: live.run !== undefined,
		streaming: partial === undefined ? undefined : contentText(partial.content),
		runningTools: (live.tools ?? []).filter((t) => t.status !== "done").map((t) => t.name),
		retry: live.generation?.retry === undefined ? undefined : shortError(live.generation.retry.error),
		failure:
			live.runFailure === undefined
				? undefined
				: `${live.runFailure.reason}${live.runFailure.detail ? `: ${shortError(live.runFailure.detail)}` : ""}`,
		queued: Array.isArray(inbox?.items) ? inbox.items.length : 0,
	};
}
