import { execFile } from "node:child_process";
import { basename } from "node:path";

/** Raised when no token can be produced. Always fail closed: no poll, no cursor move. */
export class TokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenError";
  }
}

/** Run a command and return stdout. Injected so tests never spawn a process. */
export type TokenCommandRunner = (command: readonly string[]) => Promise<string>;

/** The repository a request reads: it decides which token a GitHub App needs. */
export interface TokenTarget {
  readonly owner: string;
  readonly repo: string;
}

export interface TokenSource {
  /** Safe to log: the command's name only, never its output. */
  describe(): string;
  /**
   * The bearer token for `target`. Cached in memory for `ttlMs`, one entry per
   * distinct command; never written anywhere.
   */
  resolve(target?: TokenTarget): Promise<string>;
}

export interface TokenSourceOptions {
  /**
   * Defaults to `["gh", "auth", "token"]`. `{owner}` and `{repo}` in an argument
   * are replaced with the repository being read, for credentials that differ per
   * account (a GitHub App has one installation, and one token, per account).
   */
  readonly command?: readonly string[];
  /** Defaults to a real `execFile` (no shell, 10s timeout). */
  readonly run?: TokenCommandRunner;
  /** Defaults to 10 minutes — long enough that polling does not spawn `gh` every tick. */
  readonly ttlMs?: number;
  readonly now?: () => number;
}

/** `execFile` (not `exec`): the command is an argv array, so no shell ever parses it. */
export function execFileRunner(command: readonly string[], timeoutMs = 10_000): Promise<string> {
  const [file, ...args] = command;
  if (!file) {
    return Promise.reject(new TokenError("empty token command"));
  }
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) {
        // The error message may quote argv but never the token: `gh auth token`
        // writes the token to stdout, which is only read on success.
        reject(new TokenError(`token command failed (${basename(file)})`));
        return;
      }
      const token = stdout.trim();
      if (token.length === 0) {
        reject(new TokenError(`token command produced no output (${basename(file)})`));
        return;
      }
      resolve(token);
    });
  });
}

const PLACEHOLDER = /\{(owner|repo)\}/g;

/**
 * A value that is safe to place in an argument: a plain GitHub name that cannot
 * be read as an option (`-x`) or as a relative path (`..`).
 */
const TARGET_NAME = /^(?!\.{1,2}$)[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

/**
 * Fill `{owner}` / `{repo}` in every argument. The executable itself is never
 * templated: a watched repository must not choose which program runs.
 */
function commandFor(
  command: readonly string[],
  target: TokenTarget | undefined,
  name: string
): readonly string[] {
  const [file, ...args] = command;
  if (file === undefined) {
    return command;
  }
  return [
    file,
    ...args.map((arg) =>
      arg.replace(PLACEHOLDER, (_match, key: "owner" | "repo") => {
        const value = target?.[key];
        if (value === undefined || !TARGET_NAME.test(value)) {
          throw new TokenError(`token command needs a valid ${key} (${name})`);
        }
        return value;
      })
    )
  ];
}

/**
 * A token obtained from `gh auth token` (or a user-supplied command). The token
 * lives in a closure for at most `ttlMs`; it is never logged, never persisted,
 * and never part of a subscription record.
 */
export function createTokenSource(options: TokenSourceOptions = {}): TokenSource {
  const command = options.command ?? ["gh", "auth", "token"];
  const run = options.run ?? ((argv: readonly string[]) => execFileRunner(argv));
  const ttlMs = options.ttlMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  const name = command[0] ? basename(command[0]) : "token-command";

  // One entry per filled-in command: a command without placeholders has exactly
  // one, so its token is still shared by every watch.
  const cached = new Map<string, { value: string; expiresAt: number }>();

  return {
    describe: () => name,
    async resolve(target) {
      const argv = commandFor(command, target, name);
      const key = JSON.stringify(argv);
      const current = now();
      const hit = cached.get(key);
      if (hit && hit.expiresAt > current) {
        return hit.value;
      }
      // An expired token must not outlive its use, even if this run fails.
      for (const [other, entry] of cached) {
        if (entry.expiresAt <= current) {
          cached.delete(other);
        }
      }
      const token = await run(argv);
      const trimmed = token.trim();
      if (trimmed.length === 0) {
        throw new TokenError(`token command produced no output (${name})`);
      }
      cached.set(key, { value: trimmed, expiresAt: current + ttlMs });
      return trimmed;
    }
  };
}
