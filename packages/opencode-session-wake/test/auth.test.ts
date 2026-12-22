import { describe, expect, it, vi } from "vitest";

import { createTokenSource, execFileRunner, TokenError } from "../src/auth.js";

describe("createTokenSource", () => {
  it("trims the command output", async () => {
    const source = createTokenSource({
      command: ["gh", "auth", "token"],
      run: async () => " abc \n"
    });
    await expect(source.resolve()).resolves.toBe("abc");
  });

  it("caches the token for its TTL instead of spawning the command every tick", async () => {
    let at = 0;
    const run = vi.fn(async () => "abc");
    const source = createTokenSource({ command: ["gh"], run, ttlMs: 1_000, now: () => at });

    await source.resolve();
    at = 500;
    await source.resolve();
    expect(run).toHaveBeenCalledTimes(1);

    at = 1_001;
    await source.resolve();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("fills in the repository and caches one token per account", async () => {
    let at = 0;
    const run = vi.fn(async (argv: readonly string[]) => `token-of-${argv[1]}`);
    const source = createTokenSource({
      command: ["app-token", "{owner}"],
      run,
      ttlMs: 1_000,
      now: () => at
    });

    await expect(source.resolve({ owner: "acme", repo: "a" })).resolves.toBe("token-of-acme");
    await expect(source.resolve({ owner: "octocat", repo: "b" })).resolves.toBe("token-of-octocat");
    // Another repository of the same account reuses its token.
    await expect(source.resolve({ owner: "acme", repo: "c" })).resolves.toBe("token-of-acme");
    expect(run.mock.calls.map(([argv]) => argv)).toEqual([
      ["app-token", "acme"],
      ["app-token", "octocat"]
    ]);

    at = 1_001;
    await source.resolve({ owner: "acme", repo: "a" });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("fills in placeholders inside an argument, but never the executable", async () => {
    const run = vi.fn(async (_argv: readonly string[]) => "abc");
    const source = createTokenSource({ command: ["{owner}", "--for={owner}/{repo}"], run });
    await source.resolve({ owner: "acme", repo: "site.js" });
    expect(run).toHaveBeenCalledWith(["{owner}", "--for=acme/site.js"]);
  });

  it("shares one token between accounts when the command has no placeholder", async () => {
    const run = vi.fn(async (_argv: readonly string[]) => "abc");
    const source = createTokenSource({ command: ["gh", "auth", "token"], run });
    await source.resolve({ owner: "acme", repo: "a" });
    await source.resolve({ owner: "octocat", repo: "b" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(["--help", "", "..", "a b", "a/b"])("refuses %j as an owner", async (owner) => {
    const run = vi.fn(async (_argv: readonly string[]) => "abc");
    const source = createTokenSource({ command: ["app-token", "{owner}"], run });
    await expect(source.resolve({ owner, repo: "a" })).rejects.toBeInstanceOf(TokenError);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses to run a templated command without a repository", async () => {
    const run = vi.fn(async (_argv: readonly string[]) => "abc");
    const source = createTokenSource({ command: ["app-token", "{owner}"], run });
    await expect(source.resolve()).rejects.toMatchObject({
      message: "token command needs a valid owner (app-token)"
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("describes the command by name only", () => {
    const source = createTokenSource({ command: ["/usr/local/bin/gh", "auth", "token"] });
    expect(source.describe()).toBe("gh");
  });

  it("fails closed when the command fails or prints nothing", async () => {
    const failing = createTokenSource({
      command: ["gh"],
      run: async () => {
        throw new TokenError("token command failed (gh)");
      }
    });
    await expect(failing.resolve()).rejects.toBeInstanceOf(TokenError);

    const empty = createTokenSource({ command: ["gh"], run: async () => "   " });
    await expect(empty.resolve()).rejects.toMatchObject({ name: "TokenError" });
  });
});

describe("execFileRunner", () => {
  it("rejects an empty command", async () => {
    await expect(execFileRunner([])).rejects.toBeInstanceOf(TokenError);
  });

  it("runs without a shell and never echoes the token in an error", async () => {
    await expect(execFileRunner(["definitely-not-a-real-binary-xyz"])).rejects.toMatchObject({
      name: "TokenError",
      message: "token command failed (definitely-not-a-real-binary-xyz)"
    });
  });
});
