import { execFileSync } from "node:child_process";

/**
 * All git access goes through execFile with an argument array: never a shell, never string-built
 * commands (review C1). Callers pass validated refs only (see refs.ts).
 */
export function git(cwd: string, args: string[], opts: { allowFail?: boolean; env?: Record<string, string> } = {}): string {
  try {
    return execFileSync(
      "git",
      ["-c", "user.name=rg-engine", "-c", "user.email=rg-engine@localhost", ...args],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C", ...(opts.env ?? {}) } },
    ).trimEnd();
  } catch (e) {
    if (opts.allowFail) return "";
    const err = e as { stderr?: string; message: string };
    throw new GitError(args, (err.stderr ?? err.message).toString());
  }
}

export class GitError extends Error {
  constructor(
    public readonly args: string[],
    public readonly stderr: string,
  ) {
    super(`git ${args.join(" ")} failed: ${stderr.trim()}`);
  }
}
