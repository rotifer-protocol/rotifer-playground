/**
 * deploy/loadtest/loadtest.sh and node-host.sh (T-252), run for real with the
 * local provider (directories, no cloud, no nodes): a missing flag stops them
 * and names it, a cloud provider refuses to start without a private token
 * file, and up → count → down leaves nothing billed.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const DIR = join(__dirname, "..", "..", "deploy", "loadtest");
const ROOT = mkdtempSync(join(tmpdir(), "lt-scripts-"));

function sh(script: string, args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync("bash", [join(DIR, script), ...args], {
    env: { ...process.env, LOADTEST_TOKEN_FILE: "", ...env },
    encoding: "utf-8",
    timeout: 30_000,
  });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const cloudUp = (runDir: string) => [
  "up", "--run-dir", runDir, "--provider", "hetzner", "--run-id", "t1", "--bootstrap-machines", "2", "--workers", "1",
  "--ttl-minutes", "30", "--regions", "fsn1", "--type", "cx23", "--image", "ubuntu-24.04", "--ssh-key-ref", "k",
  "--ssh-key-file", join(ROOT, "key"), "--operator-ip", "203.0.113.7", "--port-from", "19000", "--port-to", "19100",
];

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("loadtest scripts", () => {
  it("print a --help with an example", () => {
    for (const script of ["loadtest.sh", "node-host.sh"]) {
      const r = sh(script, ["--help"]);
      expect(r.code, script).toBe(0);
      expect(r.out).toContain("Example");
    }
  });

  it("show in loadtest.sh --help the commands the dry-run workflow runs, so CI runs the example", () => {
    // Join `\` continuations, then drop the flags whose values differ by
    // place (directory, run ID, CLI path); everything else must be the same.
    const join1 = (s: string) => s.replace(/\\\n\s*/g, " ");
    const strip = (l: string) =>
      l.replace(/--(run-dir|run-id|cli) ("[^"]*"|\S+)/g, "").replace(/\s+/g, " ").trim();
    const help = join1(sh("loadtest.sh", ["--help"]).out);
    const example = help.slice(help.indexOf("Example"));
    const commands = example
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("deploy/loadtest/loadtest.sh "))
      .map(strip);
    expect(commands.map((c) => c.split(" ")[1])).toEqual(["up", "install", "start", "run", "down"]);
    const workflow = join1(readFileSync(join(DIR, "..", "..", ".github", "workflows", "loadtest-dryrun.yml"), "utf-8"))
      .split("\n")
      .map((l) => strip(l.trim().replace(/^run: /, "")));
    for (const c of commands) expect(workflow, c).toContain(c);
  });

  it("stop at a missing flag and name it", () => {
    const run = join(ROOT, "missing");
    expect(sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local"])).toMatchObject({ code: 1 });
    expect(sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local"]).err).toContain("missing --run-id");
    expect(sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "hetzner", "--run-id", "x", "--bootstrap-machines", "1",
      "--workers", "1", "--ttl-minutes", "30"]).err).toContain("missing --regions");
    expect(existsSync(join(run, "machines.tsv")), "nothing is created").toBe(false);
    expect(sh("node-host.sh", ["start", "--root", run]).err).toContain("missing --cli");
    const host = sh("node-host.sh", ["start", "--cli", "/bin/sh", "--root", run, "--machine", "m", "--count", "2",
      "--host", "127.0.0.1", "--first-port", "19000", "--batch-size", "1", "--batch-pause", "0"]);
    expect(host.code).toBe(1);
    expect(host.err).toContain("missing --bootstrap");
  });

  it("refuse more than 10 nodes on one machine", () => {
    const r = sh("node-host.sh", ["start", "--cli", "/bin/sh", "--root", join(ROOT, "eleven"), "--machine", "m", "--count", "11",
      "--host", "127.0.0.1", "--first-port", "19000", "--batch-size", "1", "--batch-pause", "0", "--no-bootstrap"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--count must be between 1 and 10");
  });

  it("refuse a cloud run without a token file, or with one others can read, before creating anything", () => {
    writeFileSync(join(ROOT, "key"), "not a key\n");
    const none = sh("loadtest.sh", cloudUp(join(ROOT, "c1")));
    expect(none.code).toBe(1);
    expect(none.err).toContain("set LOADTEST_TOKEN_FILE");
    const token = join(ROOT, "token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o644);
    const open = sh("loadtest.sh", cloudUp(join(ROOT, "c2")), { LOADTEST_TOKEN_FILE: token });
    expect(open.code).toBe(1);
    expect(open.err).toContain("make it 600");
    expect(open.err + open.out).not.toContain("dummy-not-a-token");
    expect(existsSync(join(ROOT, "c2", "machines.tsv"))).toBe(false);
  });

  it("refuse a Vultr run over 49 machines before renting any (50 firewall rules a group)", () => {
    writeFileSync(join(ROOT, "key"), "not a key\n");
    const token = join(ROOT, "vultr-token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    const run = join(ROOT, "vultr-big");
    const r = sh(
      "loadtest.sh",
      ["up", "--run-dir", run, "--provider", "vultr", "--run-id", "big", "--bootstrap-machines", "1", "--workers", "50",
        "--ttl-minutes", "30", "--regions", "fra", "--type", "vc2-1c-1gb", "--image", "2284", "--ssh-key-ref", "k",
        "--ssh-key-file", join(ROOT, "key"), "--operator-ip", "203.0.113.7", "--port-from", "19000", "--port-to", "19100"],
      // A dead local port: had the check failed, no request could leave.
      { LOADTEST_TOKEN_FILE: token, VULTR_API: "http://127.0.0.1:9" },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("vultr takes at most 49 machines per run");
    expect(r.err).toContain("--provider hetzner");
    expect(existsSync(join(run, "machines.tsv")), "nothing rented").toBe(false);
  });

  it("up, count and down with the local provider leave 0 machines billed", () => {
    const run = join(ROOT, "local");
    const up = sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local", "--run-id", "dry", "--bootstrap-machines", "1",
      "--workers", "2", "--ttl-minutes", "10"]);
    expect(up.code, up.err).toBe(0);
    expect(sh("loadtest.sh", ["count", "--run-dir", run]).out.trim()).toBe("3");
    const again = sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local", "--run-id", "dry", "--bootstrap-machines", "1",
      "--workers", "2", "--ttl-minutes", "10"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("one run per directory");
    expect(existsSync(join(run, "watchdog.pid"))).toBe(true);
    const down = sh("loadtest.sh", ["down", "--run-dir", run]);
    expect(down.code, down.err).toBe(0);
    expect(down.out).toContain("machines still billed for run dry: 0");
    expect(sh("loadtest.sh", ["count", "--run-dir", run]).out.trim()).toBe("0");
    expect(existsSync(join(run, "watchdog.pid")), "down stops the watchdog").toBe(false);
  });
});
