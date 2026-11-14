// Worker containers. Every assignment gets one directory, DATA_DIR/workers/<id>, holding its git workspace and its
// Pi configuration and session. A worker container mounts only that directory (at /worker), on its own network,
// without the supervisor's secrets. The supervisor also uses short-lived "sandbox" containers for every command that
// touches a workspace (git status/diff, tests, review), so nothing a worker writes is ever executed by the
// supervisor itself, which holds the GitHub token and the Docker socket.
import { execFile, spawn } from "node:child_process";
import { cp, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { config, SECRET_ENV } from "./config.ts";

export const WORKER_MOUNT = "/worker";
export const WORKSPACE = `${WORKER_MOUNT}/workspace`;
export const WORKER_PI_DIR = `${WORKER_MOUNT}/pi`;

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

function checkId(id: string): string {
	if (!ID.test(id)) throw new Error(`Invalid assignment id "${id}"`);
	return id;
}

/** DATA_DIR/workers/<id> as the supervisor sees it. */
export function workerDir(id: string): string {
	return join(config.paths.workers, checkId(id));
}

export function workspaceDir(id: string): string {
	return join(workerDir(id), "workspace");
}

/** The same directory as the Docker daemon sees it (bind mount source). */
function hostWorkerDir(id: string): string {
	return join(config.docker.hostDataDir, "workers", checkId(id));
}

export function containerName(id: string, kind: "worker" | "sandbox"): string {
	return `foreman-${kind}-${checkId(id)}${kind === "sandbox" ? `-${Date.now().toString(36)}` : ""}`;
}

/** Names of the variables a worker container receives (values are passed through the docker CLI's environment). */
export function workerEnvNames(): string[] {
	const pattern = /(_API_KEY|_BASE_URL|_API_BASE)$/;
	const names = Object.keys(process.env).filter((name) => pattern.test(name) || config.docker.passEnv.includes(name));
	return [...new Set(names)].filter((name) => !SECRET_ENV.includes(name));
}

/** Environment of the docker CLI process: the passed-through keys only. */
function cliEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", ...workerEnvNames()]) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
}

/** `docker run` options shared by workers and sandboxes. */
function runOptions(id: string, name: string): string[] {
	const d = config.docker;
	const options = [
		"run",
		"--rm",
		"--init",
		"--no-healthcheck",
		"--name",
		name,
		"--label",
		"foreman=1",
		"--label",
		`foreman.assignment=${id}`,
		"--network",
		d.network,
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--memory",
		d.memory,
		"--cpus",
		d.cpus,
		"--pids-limit",
		String(d.pidsLimit),
		"--mount",
		`type=bind,src=${hostWorkerDir(id)},dst=${WORKER_MOUNT}`,
		"--workdir",
		WORKSPACE,
		"-e",
		`HOME=${WORKER_MOUNT}/home`,
		"-e",
		`PI_CODING_AGENT_DIR=${WORKER_PI_DIR}`,
		"-e",
		"PI_SKIP_VERSION_CHECK=1",
		"-e",
		"GIT_TERMINAL_PROMPT=0",
		"-e",
		`GIT_AUTHOR_NAME=${config.github.gitName}`,
		"-e",
		`GIT_AUTHOR_EMAIL=${config.github.gitEmail}`,
		"-e",
		`GIT_COMMITTER_NAME=${config.github.gitName}`,
		"-e",
		`GIT_COMMITTER_EMAIL=${config.github.gitEmail}`,
	];
	for (const envName of workerEnvNames()) options.push("-e", envName);
	return options;
}

/** Spawn a long-lived interactive worker container; stdio is the process's stdio (Pi RPC over stdin/stdout). */
export function spawnWorkerContainer(id: string, command: string[]) {
	const name = containerName(id, "worker");
	const args = [...runOptions(id, name), "-i", config.docker.workerImage, ...command];
	const child = spawn("docker", args, { env: cliEnv(), stdio: ["pipe", "pipe", "pipe"] });
	return { child, name };
}

export type SandboxResult = { code: number | null; output: string; timedOut: boolean };

/** Run a bash script in a throwaway container with the assignment's directory mounted. */
export function sandbox(id: string, script: string, options: { timeoutMs?: number; maxOutput?: number } = {}): Promise<SandboxResult> {
	const timeoutMs = options.timeoutMs ?? 120_000;
	const maxOutput = options.maxOutput ?? 200_000;
	const name = containerName(id, "sandbox");
	const args = [...runOptions(id, name), config.docker.workerImage, "bash", "-lc", script];
	return new Promise((resolve) => {
		const child = spawn("docker", args, { env: cliEnv(), stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		let dropped = 0;
		const collect = (chunk: Buffer) => {
			const text = chunk.toString();
			if (output.length < maxOutput) output += text.slice(0, maxOutput - output.length);
			else dropped += text.length;
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			void removeContainer(name);
		}, timeoutMs);
		const finish = (code: number | null) => {
			clearTimeout(timer);
			if (dropped > 0) output += `\n… (${dropped} more characters)`;
			resolve({ code, output, timedOut });
		};
		child.on("error", (error) => {
			output += `docker failed: ${error.message}`;
			finish(null);
		});
		child.on("close", finish);
	});
}

function docker(args: string[], timeoutMs = 60_000): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("docker", args, { env: cliEnv(), timeout: timeoutMs }, (error, stdout, stderr) => {
			if (error) reject(new Error(`docker ${args[0]}: ${stderr.toString().trim() || error.message}`));
			else resolve(stdout.toString());
		});
	});
}

export async function removeContainer(name: string): Promise<void> {
	await docker(["rm", "-f", name]).catch(() => {});
}

/** Startup: check Docker, create the workers' network, and remove containers a previous process left behind. */
export async function initDocker(): Promise<void> {
	await docker(["version", "--format", "{{.Server.Version}}"]).then(
		(version) => console.log(`docker: engine ${version.trim()}, worker image ${config.docker.workerImage}`),
		(error) => {
			throw new Error(`Docker is not reachable (is /var/run/docker.sock mounted and DOCKER_GID set?): ${error.message}`);
		},
	);
	await docker(["image", "inspect", config.docker.workerImage]).catch(() => {
		console.warn(`docker: worker image ${config.docker.workerImage} not found locally; docker run will try to pull it`);
	});
	await docker(["network", "inspect", config.docker.network]).catch(() =>
		docker(["network", "create", "--label", "foreman=1", config.docker.network]),
	);
	const stale = (await docker(["ps", "-aq", "--filter", "label=foreman=1"]).catch(() => "")).split("\n").filter(Boolean);
	if (stale.length > 0) {
		console.log(`docker: removing ${stale.length} leftover container(s)`);
		await docker(["rm", "-f", ...stale]).catch(() => {});
	}
}

/**
 * Create an assignment's directory: the Pi config copied from the template (DATA_DIR/pi-agent, without its
 * sessions), a home directory, and an empty place for the workspace.
 */
export async function prepareWorkerDir(id: string): Promise<void> {
	const dir = workerDir(id);
	await mkdir(join(dir, "home"), { recursive: true });
	const pi = join(dir, "pi");
	await mkdir(pi, { recursive: true });
	if ((await readdir(pi)).length === 0) {
		const template = config.paths.piAgentDir;
		for (const entry of await readdir(template).catch(() => [] as string[])) {
			if (entry === "sessions") continue;
			await cp(join(template, entry), join(pi, entry), { recursive: true });
		}
	}
}
