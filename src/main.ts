// Pi Foreman: a durable supervisor agent that delegates coding assignments to Pi workers.
import { mkdir } from "node:fs/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AssignmentTools, host, reconcileAll } from "./assignments.ts";
import { config, scrubbedEnv } from "./config.ts";
import { Supervisor } from "./supervisor.ts";
import { TelegramBridge } from "./telegram.ts";
import { startWeb } from "./web.ts";

const context = BACKGROUND_CONTEXT;

for (const dir of Object.values(config.paths)) {
	if (!dir.endsWith(".sqlite")) await mkdir(dir, { recursive: true });
}

const models = builtinModels();
const { provider, modelId } = config.supervisor.model;
if (models.getModel(provider, modelId) === undefined) {
	console.warn(`warning: supervisor model ${provider}/${modelId} is not in the built-in catalog`);
}
if ((await models.checkAuth(provider)) === undefined) {
	console.warn(`warning: no credentials for provider "${provider}" (set its API key, e.g. ANTHROPIC_API_KEY)`);
}

const registry = createRegistry();
registry.install(Supervisor);
registry.install(AssignmentTools);

const storage = await openNodeSqliteStorage(config.paths.database);
const harness = await Harness.open(
	storage,
	{
		models,
		registry,
		identity: { attribution: { name: "pi-foreman", url: config.publicUrl ?? "https://github.com/earendil-works/pi" } },
		// The supervisor's read/bash tools work in the worktrees directory and never see secrets.
		env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? config.paths.work, shellEnv: scrubbedEnv() }),
		settings: {
			retry: { maxRetries: 5 },
			// Container restarts during long worker runs count as restarts of their task.
			restartLimit: 20,
			// A worker report that arrives after a failed supervisor run should still be handled.
			afterFailedRun: "continue",
		},
		onReport: (report) => {
			console.error(`[${report.kind}]`, report.error);
			if (report.kind === "task_faulted" || report.kind === "task_interrupted") {
				setTimeout(() => void reconcileAll(context).catch(() => {}), 1_000);
			}
		},
	},
	context,
);
host.harness = harness;

const root = await harness.root(context, { agent: { model: config.supervisor.model, cwd: config.paths.work } });
// Follow the environment on every start, so changing SUPERVISOR_MODEL takes effect after a restart.
await root.configure(
	{ model: config.supervisor.model, thinkingLevel: config.supervisor.thinking ?? null, cwd: config.paths.work },
	context,
);
harness.resume(); // continue runs and assignments the last process left unfinished
await reconcileAll(context);

const telegram = config.telegram === undefined ? undefined : new TelegramBridge(config.telegram, harness, root);
await startWeb(harness, root, telegram);
await telegram?.start();
console.log(`pi-foreman ready (supervisor ${provider}/${modelId}, workers ${config.worker.model})`);

let stopping = false;
const shutdown = async (signal: string) => {
	if (stopping) process.exit(1);
	stopping = true;
	console.log(`${signal}: shutting down`);
	// Closing interrupts running tasks; workers are stopped and resume after the next start.
	const timer = setTimeout(() => process.exit(0), 25_000);
	await harness.close(context).catch((error) => console.error("close failed:", error));
	clearTimeout(timer);
	process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
