import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { loadConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { pushBranch } from "../src/git.ts";
import { reset } from "../src/reset.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });

/** A repo with a local bare origin, `main` pushed, and the branch dagshift/x pushed once. */
async function withPushedBranch(): Promise<{ repo: string; origin: string }> {
  const origin = mkdtempSync(join(tmpdir(), "dagshift-origin-"));
  const repo = mkdtempSync(join(tmpdir(), "dagshift-repo-"));
  dirs.push(origin, repo);
  await git(origin, "init", "-q", "--bare", "-b", "main");
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "1\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "init");
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-q", "origin", "main");
  await git(repo, "checkout", "-q", "-b", "dagshift/x");
  writeFileSync(join(repo, "a.txt"), "2\n");
  await git(repo, "commit", "-qam", "first");
  await pushBranch(repo, "dagshift/x");
  return { repo, origin };
}

/** Delete the branch on the remote the way `dagshift reset` or a closed PR does, leaving our tracking ref stale. */
async function deleteOnRemote(origin: string, branch: string): Promise<void> {
  await git(origin, "branch", "-D", branch);
}

describe("pushBranch", () => {
  it("fetches --prune and retries once when the push is rejected with stale info", async () => {
    const { repo, origin } = await withPushedBranch();
    await deleteOnRemote(origin, "dagshift/x");
    writeFileSync(join(repo, "a.txt"), "3\n");
    await git(repo, "commit", "-qam", "second");

    // Without the retry, git itself refuses.
    const plain = await git(repo, "push", "--force-with-lease", "origin", "dagshift/x:dagshift/x");
    assert.notEqual(plain.code, 0);
    assert.match(plain.stderr, /stale info/);

    await pushBranch(repo, "dagshift/x");
    const remote = await git(origin, "rev-parse", "dagshift/x");
    const local = await git(repo, "rev-parse", "HEAD");
    assert.equal(remote.stdout.trim(), local.stdout.trim());
  });

  it("pushes normally when nothing is stale", async () => {
    const { repo, origin } = await withPushedBranch();
    writeFileSync(join(repo, "a.txt"), "4\n");
    await git(repo, "commit", "-qam", "next");
    await pushBranch(repo, "dagshift/x");
    assert.equal((await git(origin, "rev-parse", "dagshift/x")).stdout, (await git(repo, "rev-parse", "HEAD")).stdout);
  });

  it("throws for any other push failure, without retrying", async () => {
    const { repo } = await withPushedBranch();
    await assert.rejects(pushBranch(repo, "dagshift/x", "nowhere"), /nowhere|does not appear to be a git repository/);
  });
});

describe("reset ends with git fetch --prune origin", () => {
  async function resetSetup() {
    const { repo, origin } = await withPushedBranch();
    await git(repo, "checkout", "-q", "main");
    await deleteOnRemote(origin, "dagshift/x");
    const config = loadConfig({ DAGSHIFT_REPO_DIR: repo });
    const remoteRefs = async () => (await git(repo, "branch", "-r")).stdout;
    return { repo, config, remoteRefs };
  }

  it("forgets deleted remote branches locally, so the next push is not rejected", async () => {
    const { repo, config, remoteRefs } = await resetSetup();
    assert.match(await remoteRefs(), /origin\/dagshift\/x/, "the stale tracking ref exists before the reset");
    const lines: string[] = [];
    await reset(config, { yes: true, out: (l) => lines.push(l) });
    assert.doesNotMatch(await remoteRefs(), /dagshift\/x/);
    assert.match(lines.join("\n"), /Running git fetch --prune origin/);

    // A fresh run recreates the branch and pushes without trouble.
    await git(repo, "checkout", "-q", "-b", "dagshift/x");
    writeFileSync(join(repo, "a.txt"), "9\n");
    await git(repo, "commit", "-qam", "again");
    await pushBranch(repo, "dagshift/x");
  });

  it("a dry run leaves the tracking refs alone and says what it would do", async () => {
    const { config, remoteRefs } = await resetSetup();
    const lines: string[] = [];
    await reset(config, { yes: false, out: (l) => lines.push(l) });
    assert.match(await remoteRefs(), /origin\/dagshift\/x/);
    assert.match(lines.join("\n"), /Would run git fetch --prune origin/);
  });
});
