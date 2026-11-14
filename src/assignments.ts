// Assignments: durable background tasks that run one Pi worker each, and the supervisor's tools to manage them.
//
// Lifecycle of one assignment run (a pi-durable task, so every step survives restarts):
//   prepare  → update the repo mirror, create the assignment's directory and its clone on a new branch
//   work     → wait for a worker slot, run `pi --mode rpc` in a worker container until it settles
//              (after a restart the worker reopens its persisted session and is told to continue)
//   report   → post the result to the supervisor's conversation as a new input, so it reviews it
// Revisions (feedback after a run finished) start a new run of the same assignment, in the same workspace and Pi
// session, so the worker keeps its full context.
import { rm } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import {
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type Harness,
	type TaskId,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { config } from "./config.ts";
import { prepareWorkerDir, sandbox, WORKSPACE, workerDir } from "./docker.ts";
import {
	branchExists,
	changeSummary,
	collectBranch,
	defaultBranch,
	ensureMirror,
	ensurePullRequest,
	ensureWorkspace,
	parseRepo,
	pushBranch,
	repoAllowed,
	repoSlug,
	slugify,
	truncate,
} from "./git.ts";
import { appendLog, liveWorkers, readLogTail, Worker, workerSlots } from "./worker.ts";

export type AssignmentStatus =
	| "queued"
	| "preparing"
	| "running"
	| "review"
	| "published"
	| "failed"
	| "aborted"
	| "closed";

export type Assignment = {
	id: string;
	title: string;
	instructions: string;
	repo: string;
	base: string;
	branch: string;
	status: AssignmentStatus;
	model: string;
	thinking?: string;
	createdAt: number;
	updatedAt: number;
	/** The task of the current or last run. */
	taskId: number;
	runs: number;
	summary?: string;
	error?: string;
	prUrl?: string;
	costUsd?: number;
};

/** Every assignment, in one session-wide document (shown by the web UI, read by the tools). */
export const AssignmentsDoc = defineDoc<{ next: number; items: Record<string, Assignment> }>({
	kind: "foreman.assignments",
	version: 1,
	scope: "session",
	initial: () => ({ next: 1, items: {} }),
	checkpointWhen: () => false,
});

/** Set by main.ts; tools need it to abort tasks. */
export const host: { harness?: Harness; onAssignmentsChanged?: () => void } = {};

type RunInput = { assignmentId: string; prompt: string; run: number };
type RunState =
	| { phase: "prepare" }
	| { phase: "work"; prompted?: boolean }
	| { phase: "report"; status: "review" | "failed" | "aborted"; report: string };

const now = () => Date.now();

/** Includes the original request: the crash may have happened before the worker's session stored it. */
const resumePrompt = (original: string) =>
	"Your previous run was interrupted because the supervisor restarted. If you already started on the request " +
	"below, check the state of the repository (git status, git log) and continue from where you stopped; otherwise " +
	`start it now. Finish with your final report.\n\n--- Request ---\n${original}`;

async function update(
	runtime: { commit: (change: (tx: any) => any, context: Context) => Promise<void> },
	id: string,
	patch: Partial<Assignment>,
	context: Context,
): Promise<void> {
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(AssignmentsDoc);
		const item = doc.items[id];
		if (item !== undefined) Object.assign(item, clean({ ...patch, updatedAt: now() }));
		return undefined;
	}, context);
	host.onAssignmentsChanged?.();
}

/** Drop undefined fields: documents hold JSON. */
function clean<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

async function getAssignment(
	reader: { snapshot: Harness["snapshot"] },
	id: string,
	context: Context,
): Promise<Assignment | undefined> {
	const doc = await reader.snapshot(AssignmentsDoc, context);
	return doc?.items[id] as Assignment | undefined;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const AssignmentRun = defineTask<RunInput, RunState, null>({
	name: "foreman.assignment-run",
	version: 1,
	initial: () => ({ phase: "prepare" }),
	phases: {
		prepare: async (task, runtime, context) => {
			const a = await getAssignment(runtime, task.input.assignmentId, context);
			if (a === undefined) {
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
				return;
			}
			try {
				await update(runtime, a.id, { status: "preparing" }, context);
				const repo = parseRepo(a.repo);
				await ensureMirror(repo, runtime.signal);
				await prepareWorkerDir(a.id);
				await ensureWorkspace(repo, a.id, a.branch, a.base, runtime.signal);
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "work" } }), context);
			} catch (error) {
				if (runtime.signal.aborted) throw error;
				await appendLog(a.id, `⚠️ preparation failed: ${errorText(error)}`);
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "report", status: "failed", report: `Preparation failed: ${errorText(error)}` },
					}),
					context,
				);
			}
		},

		work: async (task, runtime, context) => {
			const id = task.input.assignmentId;
			let release: (() => void) | undefined;
			let worker: Worker | undefined;
			try {
				const a = await getAssignment(runtime, id, context);
				if (a === undefined) throw new Error(`assignment ${id} is missing`);
				await update(runtime, a.id, { status: "queued" }, context);
				release = await workerSlots.acquire(runtime.signal);
				worker = new Worker({ assignmentId: a.id, model: a.model, thinking: a.thinking });
				await update(runtime, a.id, { status: "running" }, context);
				await worker.start();
				const prompted = task.state.checkpoint.prompted === true;
				if (!prompted) {
					// Recorded before prompting: a restart after this point resumes instead of starting over.
					await runtime.commit(() => ({ status: "running", checkpoint: { phase: "work", prompted: true } }), context);
				}
				const result = await worker.run(
					prompted ? resumePrompt(task.input.prompt) : task.input.prompt,
					runtime.signal,
					config.worker.timeoutMinutes * 60_000,
				);
				// Closing the Harness (shutdown) also aborts the signal: leave the task as it is, to resume later.
				if (runtime.signal.aborted) return;
				const changes = await changeSummary(a.id, a.base).catch((e) => `(git summary failed: ${errorText(e)})`);
				const status = result.error !== undefined ? "failed" : result.aborted ? "aborted" : "review";
				const lines = [
					`[assignment ${a.id} ${status === "review" ? "finished" : status}] ${a.title}`,
					`Repository: ${a.repo}, branch ${a.branch} (base ${a.base})`,
					result.error ? `Error: ${result.error}` : undefined,
					`Worker's final report:\n${truncate(result.finalText.trim() || "(none)", 6000)}`,
					changes,
					"Review the work (assignment_details, run_in_sandbox). Then publish it, send the worker " +
						"feedback with message_worker, or report to the user.",
				];
				const report = lines.filter((line) => line !== undefined).join("\n\n");
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(AssignmentsDoc);
					const item = doc.items[a.id];
					if (item !== undefined) {
						item.summary = truncate(result.finalText.trim(), 4000);
						if (result.cost !== undefined) item.costUsd = result.cost;
						if (result.error !== undefined) item.error = result.error;
						item.updatedAt = now();
					}
					return { status: "running", checkpoint: { phase: "report", status, report } };
				}, context);
			} catch (error) {
				if (runtime.signal.aborted) throw error;
				await appendLog(id, `⚠️ ${errorText(error)}`).catch(() => {});
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "report", status: "failed", report: `[assignment ${id} failed]\n\n${errorText(error)}` },
					}),
					context,
				);
			} finally {
				release?.();
				await worker?.stop();
			}
		},

		report: async (task, runtime, context) => {
			const { status, report } = task.state.checkpoint;
			const id = task.input.assignmentId;
			await update(runtime, id, { status }, context);
			try {
				const main = await runtime.conversation(runtime.conversationId, context);
				await main?.submit(
					{ type: "input", content: report, whenBusy: "followUp", requestId: `assignment-report:${task.id}` },
					context,
				);
			} catch (error) {
				if (runtime.signal.aborted) throw error;
				await appendLog(id, `⚠️ could not report to the supervisor: ${errorText(error)}`).catch(() => {});
			}
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
		},
	},
	abort: async (task, runtime, context) => {
		await liveWorkers.get(task.input.assignmentId)?.stop();
		await appendLog(task.input.assignmentId, "■ aborted").catch(() => {});
		await runtime.commit(async (tx) => {
			const doc = await tx.doc(AssignmentsDoc);
			const item = doc.items[task.input.assignmentId];
			// A run aborted after it decided its report keeps that status.
			if (item !== undefined && item.taskId === (task.id as unknown as number) && task.state.checkpoint.phase !== "report") {
				item.status = "aborted";
				item.updatedAt = now();
			}
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context);
		host.onAssignmentsChanged?.();
	},
});

/**
 * Repair an assignment whose run ended without updating it (a faulted task, e.g. after too many restarts):
 * it would otherwise look active forever.
 */
export async function reconcile(a: Assignment | undefined, context: Context): Promise<Assignment | undefined> {
	const harness = host.harness;
	if (a === undefined || harness === undefined || !["queued", "preparing", "running"].includes(a.status)) return a;
	const record = await harness.getTask(a.taskId as unknown as TaskId, context);
	const finished = record === undefined || record.state.status === "terminal" || record.state.status === "completing";
	if (!finished) return a;
	await harness.commit(async (tx) => {
		const item = (await tx.doc(AssignmentsDoc)).items[a.id];
		if (item !== undefined && item.taskId === a.taskId && ["queued", "preparing", "running"].includes(item.status)) {
			item.status = "failed";
			item.error = "the run ended unexpectedly (see the activity log)";
			item.updatedAt = now();
		}
	}, context);
	host.onAssignmentsChanged?.();
	return { ...a, status: "failed", error: "the run ended unexpectedly (see the activity log)" };
}

/** Reconcile every assignment that looks active; called at startup and on task fault reports. */
export async function reconcileAll(context: Context): Promise<void> {
	const doc = await host.harness?.snapshot(AssignmentsDoc, context);
	for (const a of Object.values(doc?.items ?? {}) as Assignment[]) await reconcile(a, context).catch(() => {});
}

// ─── Tools ───────────────────────────────────────────────────────────────────

const text = (value: string, isError = false): ToolExecutionResult => ({
	output: [{ type: "text", text: value }],
	...(isError ? { isError: true } : {}),
});

const ACTIVE: AssignmentStatus[] = ["queued", "preparing", "running"];

function describe(a: Assignment): string {
	const parts = [
		`${a.id} [${a.status}] ${a.title}`,
		`  repo ${a.repo}, branch ${a.branch} (base ${a.base}), runs ${a.runs}, model ${a.model}`,
	];
	if (a.prUrl) parts.push(`  PR ${a.prUrl}`);
	if (a.costUsd !== undefined) parts.push(`  worker cost $${a.costUsd.toFixed(2)}`);
	if (a.error) parts.push(`  error: ${a.error}`);
	return parts.join("\n");
}

async function startRun(
	api: { commit: <T>(change: (tx: any) => T | Promise<T>, context: Context) => Promise<T>; conversationId: any },
	id: string,
	prompt: string,
	context: Context,
): Promise<void> {
	await api.commit(async (tx) => {
		const doc = await tx.doc(AssignmentsDoc);
		const item = doc.items[id]!;
		item.runs += 1;
		const taskId: TaskId = await tx.createTask(
			AssignmentRun,
			{ assignmentId: id, prompt, run: item.runs },
			{ ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true, abandonOnRestart: false },
		);
		item.taskId = taskId as unknown as number;
		item.status = "queued";
		item.updatedAt = now();
		delete item.error;
	}, context);
	host.onAssignmentsChanged?.();
}

const startAssignment = defineTool({
	name: "start_assignment",
	description:
		"Delegate a coding assignment to a new Pi worker agent. It works in the background in its own container, in a " +
		"clone of the GitHub repository on a new branch, and commits there; its result is reported back to you as a new message " +
		"when it finishes. Write complete, self-contained instructions: the worker sees nothing of this conversation.",
	parameters: obj({
		repo: str({ description: "GitHub repository, owner/name" }),
		title: str({ description: "Short title, used for the branch name and PR title" }),
		instructions: str({ description: "Complete instructions for the worker: goal, context, constraints, acceptance criteria" }),
		base: opt(str({ description: "Base branch; default: the repository's default branch" })),
		model: opt(str({ description: "Worker model as provider/id; default: WORKER_MODEL" })),
		thinking: opt(oneOf(["off", "minimal", "low", "medium", "high", "xhigh"])),
	}),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const repo = parseRepo(args.repo);
		if (!repoAllowed(repo)) return text(`Repository ${repoSlug(repo)} is not in ALLOWED_REPOS.`, true);
		// Resolve the base branch now, so the branch is known and a bad repository fails here, not in the background.
		const mirror = await ensureMirror(repo);
		const base = args.base ?? (await defaultBranch(mirror));
		if (!(await branchExists(mirror, base))) throw new Error(`Branch ${base} does not exist in ${repoSlug(repo)}`);
		const id = await api.commit(async (tx) => {
			const doc = await tx.doc(AssignmentsDoc);
			const id = `a${doc.next}`;
			doc.next += 1;
			const assignment: Assignment = clean({
				id,
				title: args.title,
				instructions: args.instructions,
				repo: repoSlug(repo),
				base,
				branch: `${config.github.branchPrefix}${id}-${slugify(args.title)}`,
				status: "queued" as const,
				model: args.model ?? config.worker.model,
				thinking: args.thinking ?? config.worker.thinking,
				createdAt: now(),
				updatedAt: now(),
				taskId: 0,
				runs: 0,
			});
			doc.items[id] = assignment;
			return id;
		}, context);
		const a = (await getAssignment(api, id, context))!;
		await appendLog(id, `Assignment created: ${a.title} (${a.repo}@${a.base} → ${a.branch})`);
		await startRun(api, id, `# Assignment: ${a.title}\n\n${args.instructions}`, context);
		return text(`Started ${id} on ${a.repo}, branch ${a.branch}. You will get its report when it finishes.`);
	},
});

const listAssignments = defineTool({
	name: "list_assignments",
	description: "List assignments and their status. By default only active ones and those awaiting review.",
	parameters: obj({ all: opt(bool({ description: "Include published, failed, aborted, and closed ones" })) }),
	replay: "safe",
	execute: async (args, api, context) => {
		const doc = await api.snapshot(AssignmentsDoc, context);
		const items = Object.values(doc?.items ?? {}) as Assignment[];
		const shown = args.all ? items : items.filter((a) => [...ACTIVE, "review"].includes(a.status));
		return text(shown.length === 0 ? "No assignments." : shown.map(describe).join("\n"));
	},
});

const assignmentDetails = defineTool({
	name: "assignment_details",
	description:
		"Details of one assignment: status, the worker's last report, git status/commits/diff stat, and the tail of its " +
		"activity log. Use run_in_sandbox for the full diff or to run its tests.",
	parameters: obj({ id: str(), logLines: opt(num({ description: "Log lines to include (default 40)" })) }),
	replay: "safe",
	execute: async (args, api, context) => {
		const a = await reconcile(await getAssignment(api, args.id, context), context);
		if (a === undefined) return text(`No assignment ${args.id}.`, true);
		const log = (await readLogTail(a.id)).trimEnd().split("\n").slice(-(args.logLines ?? 40)).join("\n");
		const changes = a.status === "closed" ? "(closed: workspace removed)" : await changeSummary(a.id, a.base).catch((e) => `(no workspace: ${errorText(e)})`);
		return text(
			[
				describe(a),
				`Instructions:\n${truncate(a.instructions, 3000)}`,
				a.summary ? `Worker's last report:\n${a.summary}` : "No report yet.",
				changes,
				`Recent activity:\n${log || "(empty)"}`,
			].join("\n\n"),
		);
	},
});

const messageWorker = defineTool({
	name: "message_worker",
	description:
		"Send a message to an assignment's worker. While it is running, the message steers it at its next step. After it " +
		"finished (review/failed/aborted/published), it starts a new run in the same workspace with the worker's full " +
		"previous context: use this to request fixes or changes.",
	parameters: obj({ id: str(), message: str() }),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const a = await reconcile(await getAssignment(api, args.id, context), context);
		if (a === undefined) return text(`No assignment ${args.id}.`, true);
		const live = liveWorkers.get(a.id);
		if (live?.running) {
			await live.steer(args.message);
			return text(`Steered ${a.id}.`);
		}
		if (ACTIVE.includes(a.status)) return text(`${a.id} is ${a.status}; its worker has not started yet. Try again shortly.`, true);
		if (a.status === "closed") return text(`${a.id} is closed (its workspace was removed).`, true);
		await startRun(api, a.id, args.message, context);
		return text(`Started run ${a.runs + 1} of ${a.id} with your message. You will get its report.`);
	},
});

const abortAssignment = defineTool({
	name: "abort_assignment",
	description: "Stop an assignment's running worker. The workspace and branch are kept; message_worker can resume it.",
	parameters: obj({ id: str() }),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const a = await reconcile(await getAssignment(api, args.id, context), context);
		if (a === undefined) return text(`No assignment ${args.id}.`, true);
		if (!ACTIVE.includes(a.status)) return text(`${a.id} is not running (${a.status}).`);
		await host.harness!.abortTask(a.taskId as unknown as TaskId, context);
		return text(`Aborting ${a.id}.`);
	},
});

const publishAssignment = defineTool({
	name: "publish_assignment",
	description:
		"Publish an assignment: commit leftover changes, push its branch to GitHub, and open a pull request (or return " +
		"the existing one). Review the work first.",
	parameters: obj({
		id: str(),
		title: opt(str({ description: "PR title; default: the assignment title" })),
		body: opt(str({ description: "PR description (markdown)" })),
		draft: opt(bool()),
	}),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const a = await reconcile(await getAssignment(api, args.id, context), context);
		if (a === undefined) return text(`No assignment ${args.id}.`, true);
		if (ACTIVE.includes(a.status)) return text(`${a.id} is still ${a.status}; wait for it or abort it first.`, true);
		if (a.status === "closed") return text(`${a.id} is closed (its workspace was removed).`, true);
		const repo = parseRepo(a.repo);
		const ahead = await collectBranch(repo, a.id, a.branch, a.base, `${a.title}\n\nRemaining changes of foreman assignment ${a.id}.`);
		if (ahead === 0) return text(`${a.id} has no commits ahead of ${a.base}; nothing to publish.`, true);
		await pushBranch(repo, a.branch);
		const body =
			args.body ??
			`${a.summary ?? ""}\n\n---\nDelegated by Pi Foreman, assignment \`${a.id}\`.\n\n<details><summary>Instructions</summary>\n\n${a.instructions}\n\n</details>`;
		const pr = await ensurePullRequest(repo, a.branch, a.base, args.title ?? a.title, body, args.draft ?? false);
		await api.commit(async (tx) => {
			const doc = await tx.doc(AssignmentsDoc);
			const item = doc.items[a.id];
			if (item !== undefined) {
				item.prUrl = pr.url;
				item.status = "published";
				item.updatedAt = now();
			}
		}, context);
		host.onAssignmentsChanged?.();
		await appendLog(a.id, `⬆ pushed ${a.branch}; PR ${pr.url}`);
		return text(`${pr.created ? "Opened" : "Updated"} PR #${pr.number}: ${pr.url}`);
	},
});

const closeAssignment = defineTool({
	name: "close_assignment",
	description:
		"Close a finished assignment and delete its workspace and worker session (any pushed branch/PR stays). Use " +
		"when it is merged or abandoned.",
	parameters: obj({ id: str() }),
	replay: "safe",
	execute: async (args, api, context) => {
		const a = await reconcile(await getAssignment(api, args.id, context), context);
		if (a === undefined) return text(`No assignment ${args.id}.`, true);
		if (ACTIVE.includes(a.status)) return text(`${a.id} is still ${a.status}; abort it first.`, true);
		// Workers can leave read-only files behind: make everything writable in a sandbox first.
		await sandbox(a.id, `chmod -R u+rwX /worker 2>/dev/null; true`, { timeoutMs: 120_000 }).catch(() => undefined);
		await rm(workerDir(a.id), { recursive: true, force: true });
		await api.commit(async (tx) => {
			const doc = await tx.doc(AssignmentsDoc);
			const item = doc.items[a.id];
			if (item !== undefined) {
				item.status = "closed";
				item.updatedAt = now();
			}
		}, context);
		host.onAssignmentsChanged?.();
		return text(`Closed ${a.id}.`);
	},
});

const runInSandbox = defineTool({
	name: "run_in_sandbox",
	description:
		`Run a bash command in a fresh, isolated container with an assignment's workspace (cwd ${WORKSPACE}), to review ` +
		"its work: git diff/log, read files, run tests or linters. The container has the worker's tools and network " +
		"access but no credentials. Changes to files persist in the workspace, so prefer read-only commands; ask the " +
		"worker (message_worker) to change code.",
	parameters: obj({
		id: str({ description: "Assignment ID" }),
		command: str({ description: "bash command, e.g. git diff origin/main --stat; npm test" }),
		timeoutSeconds: opt(num({ description: "Default 120, at most 1800" })),
	}),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const a = await reconcile(await getAssignment(api, args.id, context), context);
		if (a === undefined) return text(`No assignment ${args.id}.`, true);
		if (a.status === "closed") return text(`${a.id} is closed (its workspace was removed).`, true);
		const timeoutMs = Math.min(1800, Math.max(5, args.timeoutSeconds ?? 120)) * 1000;
		const result = await sandbox(a.id, args.command, { timeoutMs, maxOutput: 60_000 });
		const status = result.timedOut ? `timed out after ${timeoutMs / 1000}s` : `exit code ${result.code}`;
		return text(`${result.output.trimEnd() || "(no output)"}\n[${status}]`, result.code !== 0);
	},
});

export const AssignmentTools = defineExtension({
	name: "foreman-assignments",
	tasks: [AssignmentRun],
	tools: [
		startAssignment,
		listAssignments,
		assignmentDetails,
		messageWorker,
		abortAssignment,
		publishAssignment,
		closeAssignment,
		runInSandbox,
	],
});
