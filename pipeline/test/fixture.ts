import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Fixture {
  dir: string;
  git(...args: string[]): string;
  write(file: string, content: string): void;
  read(file: string): string;
  /** Commit all changes with an explicit committer/author date (ISO) so tests can shuffle time. */
  commit(msg: string, date?: string): string;
  cleanup(): void;
}

export function createRepo(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "rg-fixture-"));
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args],
      { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } },
    ).trimEnd();
  run(["init", "-q", "-b", "main"]);
  run(["config", "core.autocrlf", "false"]); // engine calls read repo config, not our -c flags
  const f: Fixture = {
    dir,
    git: (...args) => run(args),
    write(file, content) {
      const p = join(dir, file);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, content);
    },
    read: (file) => readFileSync(join(dir, file), "utf8"),
    commit(msg, date = "2024-01-01T00:00:00Z") {
      run(["add", "-A"]);
      run(["commit", "-q", "-m", msg], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
      return run(["rev-parse", "HEAD"]);
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  return f;
}
