/**
 * deploy/loadtest/loadtest.sh and node-host.sh (T-252), run for real with the
 * local provider (directories, no cloud, no nodes): a missing flag stops them
 * and names it, a cloud provider refuses to start without a private token
 * file, and up → count → down leaves nothing billed.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const cloudUp = (runDir: string, maxMachines: string[] = ["--max-machines", "3"]) => [
  "up", "--run-dir", runDir, "--provider", "hetzner", "--run-id", "t1", "--bootstrap-machines", "2", "--workers", "1",
  "--ttl-minutes", "30", "--regions", "fsn1", "--type", "cx23", "--image", "ubuntu-24.04", "--ssh-key-ref", "k",
  "--ssh-key-file", join(ROOT, "key"), "--operator-ip", "203.0.113.7", "--port-from", "19000", "--port-to", "19100",
  ...maxMachines,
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

  it("refuse a Hetzner run without --max-machines, or over it, before renting any (account vCPU limit)", () => {
    writeFileSync(join(ROOT, "key"), "not a key\n");
    const token = join(ROOT, "hetzner-token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    // A dead local port: had a check failed, no request could leave.
    const env = { LOADTEST_TOKEN_FILE: token, HETZNER_API: "http://127.0.0.1:9" };
    const none = sh("loadtest.sh", cloudUp(join(ROOT, "h-none"), []), env);
    expect(none.code).toBe(1);
    expect(none.err).toContain("missing --max-machines");
    expect(existsSync(join(ROOT, "h-none", "machines.tsv"))).toBe(false);
    // 2 bootstrap + 1 worker = 3 machines; the account has room for 2.
    const over = sh("loadtest.sh", cloudUp(join(ROOT, "h-over"), ["--max-machines", "2"]), env);
    expect(over.code).toBe(1);
    expect(over.err).toContain("hetzner takes at most 2 machines per run");
    expect(over.err).toContain("Limits page");
    expect(over.err).not.toContain("curl");
    expect(existsSync(join(ROOT, "h-over", "machines.tsv")), "nothing rented").toBe(false);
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

  it("read the wall clock without date, whose %3N reads ahead on uutils coreutils", () => {
    // uutils' date (Ubuntu's, and the CI runners') drops the leading zeros of
    // %N before cutting it to 3 digits: .022 s comes out as .224. A date on
    // PATH that answers a wrong 13-digit time stands in for it; every time
    // the scripts record must still fall between two reads of this clock.
    const fake = join(ROOT, "fake-date");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, "date"), "#!/bin/sh\necho 1000000000224\n");
    chmodSync(join(fake, "date"), 0o755);
    const env = { ...process.env, PATH: `${fake}:${process.env.PATH}` };
    const reads: Record<string, () => string> = {
      "node-host.sh clock": () => spawnSync("bash", [join(DIR, "node-host.sh"), "clock"], { env, encoding: "utf-8" }).stdout,
      // loadtest.sh has no command that prints the time: run its now_ms.
      "loadtest.sh now_ms": () =>
        spawnSync("bash", ["-c", `eval "$(sed -n '/^now_ms() {/,/^}/p' "$0")"; now_ms`, join(DIR, "loadtest.sh")], {
          env,
          encoding: "utf-8",
        }).stdout,
    };
    for (const [name, read] of Object.entries(reads)) {
      const before = Date.now();
      const out = read().trim();
      const after = Date.now();
      expect(out, name).toMatch(/^\d{13}$/);
      expect(Number(out), name).toBeGreaterThanOrEqual(before - 1);
      expect(Number(out), name).toBeLessThanOrEqual(after + 1);
    }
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

/**
 * `down` and `count` are what tells you nothing is billed any more. When the
 * cloud API cannot answer, the count is unknown: they must fail, name the
 * provider and the step, and never print 0. A fake API on loopback plays each
 * failure; "ok" is the control (an empty run really is 0).
 */
describe("down and count when the cloud API fails", () => {
  type Mode = "ok" | "401" | "garbage" | "nolist";
  let mode: Mode = "ok";
  let server: Server;
  let api = "";

  /** Like sh(), but async: the fake API lives in this process and must keep answering. */
  function shAsync(args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
    return new Promise((resolve) => {
      const child = spawn("bash", [join(DIR, "loadtest.sh"), ...args], { env: { ...process.env, ...env } });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, out, err });
      });
    });
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = req.url ?? "";
      if (mode === "401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"error":{"message":"unable to authenticate"}}');
      } else if (mode === "garbage") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>maintenance</html>");
      } else if (mode === "nolist") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"meta":{}}');
      } else if (url.startsWith("/servers")) {
        res.end('{"servers":[],"meta":{"pagination":{"next_page":null}}}');
      } else if (url.startsWith("/instances")) {
        res.end('{"instances":[],"meta":{"links":{"next":""}}}');
      } else if (url.startsWith("/firewalls")) {
        res.end('{"firewalls":[],"firewall_groups":[]}');
      } else {
        res.end("{}");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function runDir(provider: string, tag: string): { dir: string; env: Record<string, string> } {
    const dir = join(ROOT, `api-${provider}-${tag}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.env"), `PROVIDER=${provider}\nRUN_ID=t1\n`);
    const token = join(ROOT, "api-token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    return { dir, env: { LOADTEST_TOKEN_FILE: token } };
  }

  const PROVIDERS: Array<[string, string]> = [["hetzner", "HETZNER_API"], ["vultr", "VULTR_API"]];
  const FAILURES: Array<[string, Mode | "network"]> = [
    ["the API cannot be reached", "network"],
    ["the token is refused (HTTP 401)", "401"],
    ["the answer is not JSON", "garbage"],
    ["the answer has no machine list", "nolist"],
  ];

  for (const [provider, apiVar] of PROVIDERS) {
    it(`${provider}: an empty run counts 0 and down succeeds (control)`, async () => {
      mode = "ok";
      const { dir, env } = runDir(provider, "ok");
      const count = await shAsync(["count", "--run-dir", dir], { ...env, [apiVar]: api });
      expect(count.code, count.err).toBe(0);
      expect(count.out.trim()).toBe("0");
      const down = await shAsync(["down", "--run-dir", dir], { ...env, [apiVar]: api });
      expect(down.code, down.err).toBe(0);
      expect(down.out).toContain("machines still billed for run t1: 0");
    });

    for (const [what, m] of FAILURES) {
      it(`${provider}: count and down fail, naming the provider, when ${what}`, async () => {
        mode = m === "network" ? "ok" : m;
        const { dir, env } = runDir(provider, m);
        const target = m === "network" ? "http://127.0.0.1:9" : api;
        for (const cmd of ["count", "down"]) {
          const r = await shAsync([cmd, "--run-dir", dir], { ...env, [apiVar]: target });
          expect(r.code, `${cmd}: ${r.out}${r.err}`).not.toBe(0);
          expect(r.out, `${cmd} printed a count`).not.toMatch(/^\s*0\s*$|billed for run t1: 0/m);
          expect(r.err, cmd).toContain(provider);
          expect(r.err, cmd).toContain("unknown");
          expect(r.err + r.out, "the token never shows").not.toContain("dummy-not-a-token");
        }
      }, 120_000);
    }
  }
});
