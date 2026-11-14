// Git and GitHub operations run by the supervisor (never by workers): cloning, worktrees, pushing, pull requests.
// The GitHub token reaches git only through a credential helper in this process's child environment, so it is never
// written to disk or into a repository's config, and worker processes never receive it.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { config, scrubbedEnv } from "./config.ts";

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

/**
 * Settings that keep git from running code or helpers configured inside a repository (hooks, fsmonitor, external
 * diff, signing, filters' cousins). Worker-written repository config is not trusted.
 */
const HARDENING = [
	"-c", "core.hooksPath=/dev/null",
	"-c", "core.fsmonitor=false",
	"-c", "core.askPass=",
	"-c", "commit.gpgSign=false",
	"-c", "tag.gpgSign=false",
	"-c", "diff.external=",
	"-c", "credential.helper=",
];

function gitEnv(withToken: boolean): Record<string, string> {
	const base = scrubbedEnv({
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: config.github.gitName,
		GIT_AUTHOR_EMAIL: config.github.gitEmail,
		GIT_COMMITTER_NAME: config.github.gitName,
		GIT_COMMITTER_EMAIL: config.github.gitEmail,
	});
	const token = config.github.token;
	if (token === undefined || !withToken) return base;
	return {
		...base,
		FOREMAN_GIT_TOKEN: token,
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
		GIT_CONFIG_VALUE_0: '!f() { echo username=x-access-token; echo "password=$FOREMAN_GIT_TOKEN"; }; f',
		GIT_CONFIG_KEY_1: "credential.https://github.com.useHttpPath",
		GIT_CONFIG_VALUE_1: "false",
	};
}

const NETWORK = new Set(["clone", "fetch", "push", "ls-remote", "remote"]);

/** Run git hardened; the GitHub token is only available to commands that talk to GitHub. */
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

export function repoDir(repo: RepoRef): string {
	return join(config.paths.repos, repo.owner, repo.name);
}

const locks = new Map<string, Promise<unknown>>();

/** Serialize git work per repository (clone, fetch and worktree changes take the same locks). */
export function withRepoLock<T>(repo: RepoRef, fn: () => Promise<T>): Promise<T> {
	const key = repoSlug(repo).toLowerCase();
	const previous = locks.get(key) ?? Promise.resolve();
	const next = previous.catch(() => {}).then(fn);
	locks.set(key, next);
	void next.finally(() => {
		if (locks.get(key) === next) locks.delete(key);
	}).catch(() => {});
	return next;
}

/** Clone the repository once, or fetch it. Returns the local clone that worktrees are created from. */
export function ensureRepo(repo: RepoRef, signal?: AbortSignal): Promise<string> {
	return withRepoLock(repo, async () => {
		const dir = repoDir(repo);
		if (!existsSync(join(dir, ".git"))) {
			// Clone next to the target and rename, so an interrupted clone never looks like a valid one.
			await mkdir(dirname(dir), { recursive: true });
			const temp = `${dir}.cloning-${process.pid}-${Date.now()}`;
			await rm(temp, { recursive: true, force: true });
			try {
				await git(["clone", `https://github.com/${repoSlug(repo)}.git`, temp], config.paths.repos, signal);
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

export async function defaultBranch(dir: string): Promise<string> {
	try {
		const ref = (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir)).trim();
		return ref.replace(/^origin\//, "");
	} catch {
		await git(["remote", "set-head", "origin", "--auto"], dir);
		return (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir)).trim().replace(/^origin\//, "");
	}
}

async function validWorktree(worktree: string, branch: string): Promise<boolean> {
	if (!existsSync(join(worktree, ".git"))) return false;
	try {
		const current = (await git(["rev-parse", "--abbrev-ref", "HEAD"], worktree)).trim();
		await git(["status", "--porcelain"], worktree);
		return current === branch;
	} catch {
		return false;
	}
}

/** Create the assignment's worktree on a new branch from origin/<base>. Idempotent, repairs interrupted creation. */
export function ensureWorktree(
	repo: RepoRef,
	repoPath: string,
	worktree: string,
	branch: string,
	base: string,
	signal?: AbortSignal,
): Promise<void> {
	return withRepoLock(repo, () => createWorktree(repoPath, worktree, branch, base, signal));
}

async function createWorktree(repoPath: string, worktree: string, branch: string, base: string, signal?: AbortSignal): Promise<void> {
	if (await validWorktree(worktree, branch)) return;
	await rm(worktree, { recursive: true, force: true });
	await mkdir(dirname(worktree), { recursive: true });
	await git(["worktree", "prune"], repoPath, signal);
	const branchExists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoPath).then(
		() => true,
		() => false,
	);
	if (branchExists) await git(["worktree", "add", worktree, branch], repoPath, signal);
	else await git(["worktree", "add", "-b", branch, worktree, `origin/${base}`], repoPath, signal);
}

/** A short, human-readable description of what the worker changed relative to its base. */
export async function changeSummary(worktree: string, base: string): Promise<string> {
	const parts: string[] = [];
	const status = (await git(["status", "--short"], worktree).catch((e) => String(e))).trim();
	parts.push(status === "" ? "Working tree clean." : `Uncommitted changes:\n${truncate(status, 2000)}`);
	const log = (await git(["log", "--oneline", `origin/${base}..HEAD`], worktree).catch(() => "")).trim();
	parts.push(log === "" ? "No new commits." : `Commits:\n${truncate(log, 2000)}`);
	const stat = (await git(["diff", "--no-ext-diff", "--no-textconv", "--stat", `origin/${base}`], worktree).catch(() => "")).trim();
	if (stat !== "") parts.push(`Diff vs origin/${base}:\n${truncate(stat, 3000)}`);
	return parts.join("\n\n");
}

export async function commitAll(worktree: string, message: string): Promise<boolean> {
	const status = (await git(["status", "--porcelain"], worktree)).trim();
	if (status === "") return false;
	await git(["add", "-A"], worktree);
	await git(["commit", "--no-verify", "-m", message], worktree);
	return true;
}

export async function push(worktree: string, branch: string, signal?: AbortSignal): Promise<void> {
	if (config.github.token === undefined) throw new Error("GITHUB_TOKEN is not configured; cannot push");
	await git(["push", "--no-verify", "--force-with-lease", "-u", "origin", `${branch}:${branch}`], worktree, signal);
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
