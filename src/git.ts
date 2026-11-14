// Git and GitHub. The supervisor keeps a bare mirror per repository (DATA_DIR/repos/<owner>/<name>.git) that no
// container ever mounts; only there does git run with the GitHub token. Each assignment gets a standalone clone in its
// worker directory. After a worker touched it, the supervisor runs git in it only inside sandbox containers, and
// brings commits back as a git bundle (plain data) to push them from the mirror.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { config, scrubbedEnv } from "./config.ts";
import { sandbox, WORKER_MOUNT, workerDir, workspaceDir } from "./docker.ts";

export type RepoRef = { owner: string; name: string };

export function parseRepo(input: string): RepoRef {
	const trimmed = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
	const match = /^(?:https?:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
	if (match === null) throw new Error(`Not a GitHub repository: "${input}" (use owner/name)`);
	const [owner, name] = [match[1]!, match[2]!];
	if ([owner, name].some((part) => part.startsWith(".") || part.startsWith("-"))) {
		throw new Error(`Invalid repository name: "${input}"`);
	}
	return { owner, name };
}

export function repoSlug(repo: RepoRef): string {
	return `${repo.owner}/${repo.name}`;
}

export function repoAllowed(repo: RepoRef): boolean {
	const patterns = config.github.allowedRepos;
	if (patterns.length === 0) return true;
	const slug = repoSlug(repo).toLowerCase();
	return patterns.some((pattern) => {
		const p = pattern.toLowerCase();
		return p.endsWith("/*") ? slug.startsWith(p.slice(0, -1)) : slug === p;
	});
}

const githubUrl = (repo: RepoRef) => `https://github.com/${repoSlug(repo)}.git`;

/** Keep git from running anything configured in a repository (defense in depth: only trusted repos get here). */
const HARDENING = [
	"-c", "core.hooksPath=/dev/null",
	"-c", "core.fsmonitor=false",
	"-c", "core.askPass=",
	"-c", "commit.gpgSign=false",
	"-c", "credential.helper=",
];

function gitEnv(withToken: boolean): Record<string, string> {
	const base = scrubbedEnv({ GIT_TERMINAL_PROMPT: "0" });
	const token = config.github.token;
	if (token === undefined || !withToken) return base;
	return {
		...base,
		FOREMAN_GIT_TOKEN: token,
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
		GIT_CONFIG_VALUE_0: '!f() { echo username=x-access-token; echo "password=$FOREMAN_GIT_TOKEN"; }; f',
	};
}

const NETWORK = new Set(["clone", "fetch", "push", "ls-remote"]);

/** Run git in the supervisor (mirrors and fresh clones only). The token is available to network commands only. */
export function git(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			[...HARDENING, ...args],
			{ cwd, env: gitEnv(NETWORK.has(args[0] ?? "")), maxBuffer: 64 * 1024 * 1024, signal, timeout: 15 * 60_000 },
			(error, stdout, stderr) => {
				if (error) reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim() || error.message}`));
				else resolve(stdout.toString());
			},
		);
	});
}

export function mirrorDir(repo: RepoRef): string {
	return join(config.paths.repos, repo.owner, `${repo.name}.git`);
}

const locks = new Map<string, Promise<unknown>>();

/** Serialize git work per repository. */
export function withRepoLock<T>(repo: RepoRef, fn: () => Promise<T>): Promise<T> {
	const key = repoSlug(repo).toLowerCase();
	const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
	locks.set(key, next);
	void next
		.finally(() => {
			if (locks.get(key) === next) locks.delete(key);
		})
		.catch(() => {});
	return next;
}

/** Create or update the bare mirror (branches only). Returns its path. */
export function ensureMirror(repo: RepoRef, signal?: AbortSignal): Promise<string> {
	return withRepoLock(repo, async () => {
		const dir = mirrorDir(repo);
		if (!existsSync(join(dir, "HEAD"))) {
			await mkdir(dirname(dir), { recursive: true });
			const temp = `${dir}.cloning-${process.pid}-${Date.now()}`;
			try {
				await git(["clone", "--bare", githubUrl(repo), temp], config.paths.repos, signal);
				await git(["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"], temp);
				await rename(temp, dir);
			} finally {
				await rm(temp, { recursive: true, force: true });
			}
		} else {
			await git(["fetch", "--prune", "origin"], dir, signal);
		}
		return dir;
	});
}

export async function defaultBranch(mirror: string): Promise<string> {
	return (await git(["symbolic-ref", "--short", "HEAD"], mirror)).trim();
}

export async function branchExists(mirror: string, branch: string): Promise<boolean> {
	return git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], mirror).then(
		() => true,
		() => false,
	);
}

/**
 * Create the assignment's workspace: a standalone clone of the mirror on a new branch from <base>, with origin
 * pointing at GitHub (no credentials). Cloned into a temp directory and renamed, so the supervisor only ever runs git
 * in a clone no worker has touched. Idempotent.
 */
export function ensureWorkspace(repo: RepoRef, id: string, branch: string, base: string, signal?: AbortSignal): Promise<void> {
	return withRepoLock(repo, async () => {
		const target = workspaceDir(id);
		if (existsSync(join(target, ".git"))) return;
		const temp = join(workerDir(id), `.workspace-${Date.now()}`);
		await rm(target, { recursive: true, force: true });
		try {
			await git(["clone", "--no-hardlinks", mirrorDir(repo), temp], workerDir(id), signal);
			const start = (await branchExists(mirrorDir(repo), branch)) ? `origin/${branch}` : `origin/${base}`;
			await git(["checkout", "-q", "-b", branch, start], temp, signal);
			await git(["remote", "set-url", "origin", githubUrl(repo)], temp);
			await rename(temp, target);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});
}

/** Single-quote for bash. */
export function shq(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** What the worker changed relative to its base, computed in a sandbox. */
export async function changeSummary(id: string, base: string): Promise<string> {
	const b = shq(`origin/${base}`);
	const result = await sandbox(
		id,
		`set +e
s=$(git status --short 2>&1); if [ -z "$s" ]; then echo "Working tree clean."; else echo "Uncommitted changes:"; echo "$s" | head -n 60; fi
echo
l=$(git log --oneline ${b}..HEAD 2>&1); if [ -z "$l" ]; then echo "No new commits."; else echo "Commits:"; echo "$l" | head -n 40; fi
echo
d=$(git diff --no-ext-diff --no-textconv --stat ${b} 2>&1 | tail -n 60); [ -n "$d" ] && { echo ${shq(`Diff vs origin/${base}:`)}; echo "$d"; }
true`,
		{ timeoutMs: 60_000, maxOutput: 8_000 },
	);
	return result.output.trim() || `(git summary failed, exit ${result.code})`;
}

/**
 * Commit leftovers and bring the branch into the mirror via a bundle. Returns the number of commits ahead of base.
 */
export async function collectBranch(repo: RepoRef, id: string, branch: string, base: string, message: string): Promise<number> {
	const bundle = `${WORKER_MOUNT}/publish.bundle`;
	const script = `set -e
git checkout -q ${shq(branch)}
if [ -n "$(git status --porcelain)" ]; then git add -A && git -c core.hooksPath=/dev/null commit -q --no-verify -m ${shq(message)}; fi
rm -f ${bundle}
count=$(git rev-list --count ${shq(`origin/${base}`)}..HEAD)
echo "ahead=$count"
if [ "$count" -gt 0 ]; then git bundle create -q ${bundle} ${shq(`refs/heads/${branch}`)}; fi`;
	const result = await sandbox(id, script, { timeoutMs: 300_000 });
	if (result.code !== 0) throw new Error(`Collecting the branch failed:\n${result.output.trim()}`);
	const ahead = Number(/ahead=(\d+)/.exec(result.output)?.[1] ?? "0");
	if (ahead === 0) return 0;
	// Copy the bundle somewhere workers cannot reach before reading it, refusing symlinks.
	const source = join(workerDir(id), "publish.bundle");
	const info = await lstat(source);
	if (!info.isFile()) throw new Error("publish.bundle is not a regular file");
	const privateCopy = join(config.paths.repos, `.${id}-${Date.now()}.bundle`);
	await copyFile(source, privateCopy);
	try {
		await withRepoLock(repo, () =>
			git(["fetch", "--no-write-fetch-head", privateCopy, `+refs/heads/${branch}:refs/heads/${branch}`], mirrorDir(repo)),
		);
	} finally {
		await rm(privateCopy, { force: true });
	}
	return ahead;
}

/** Push the branch from the mirror (the only place git sees the token). */
export async function pushBranch(repo: RepoRef, branch: string): Promise<void> {
	if (config.github.token === undefined) throw new Error("GITHUB_TOKEN is not configured; cannot push");
	await withRepoLock(repo, () =>
		git(["push", "--force", githubUrl(repo), `refs/heads/${branch}:refs/heads/${branch}`], mirrorDir(repo)),
	);
}

async function github(path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
	if (config.github.token === undefined) throw new Error("GITHUB_TOKEN is not configured");
	const response = await fetch(`https://api.github.com${path}`, {
		method: init.method ?? "GET",
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${config.github.token}`,
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "pi-foreman",
			...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
	const text = await response.text();
	const data = text === "" ? null : JSON.parse(text);
	if (!response.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: ${response.status} ${data?.message ?? text}`);
	return data;
}

/** Open a pull request for the branch, or return the open one. */
export async function ensurePullRequest(
	repo: RepoRef,
	branch: string,
	base: string,
	title: string,
	body: string,
	draft: boolean,
): Promise<{ url: string; number: number; created: boolean }> {
	const existing = await github(
		`/repos/${repoSlug(repo)}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}`,
	);
	if (Array.isArray(existing) && existing.length > 0) {
		return { url: existing[0].html_url, number: existing[0].number, created: false };
	}
	const pr = await github(`/repos/${repoSlug(repo)}/pulls`, {
		method: "POST",
		body: { title, head: branch, base, body, draft },
	});
	return { url: pr.html_url, number: pr.number, created: true };
}

export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n… (${text.length - max} more characters)`;
}

export function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40)
			.replace(/-+$/, "") || "task"
	);
}
