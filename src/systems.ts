/**
 * How the harness hands a mission to the system under test. Either way the system gets the whole
 * job once and delivers desks to the harness inbox as its team finishes them.
 */
import { execFile, spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MissionSystem } from "./mission-runner.js";

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {});
    else process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * Runs a shell command once for the whole mission. It gets the mission JSON on stdin and in
 * $SCHRUTE_MISSION_FILE (MISSION.md in $SCHRUTE_MISSION_MD), and the inbox in $SCHRUTE_INBOX_URL.
 * The harness stops it when every desk is resolved.
 */
export function commandSystem(command: string): MissionSystem {
  return {
    kind: "command",
    target: command,
    async start(mission, inbox, signal) {
      const work = await mkdtemp(join(tmpdir(), "schrute-mission-"));
      const jsonFile = join(work, "mission.json");
      const mdFile = join(work, "MISSION.md");
      const json = JSON.stringify(mission.json);
      await writeFile(jsonFile, json);
      await writeFile(mdFile, mission.markdown);
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(command, {
            shell: true,
            detached: process.platform !== "win32",
            stdio: ["pipe", "inherit", "pipe"],
            env: { ...process.env, SCHRUTE_MISSION_FILE: jsonFile, SCHRUTE_MISSION_MD: mdFile, SCHRUTE_INBOX_URL: inbox.url },
          });
          let stderr = "";
          child.stderr.on("data", (b: Buffer) => {
            stderr = (stderr + b.toString()).slice(-2000);
            process.stderr.write(b);
          });
          const onAbort = () => {
            killTree(child.pid);
            resolve();
          };
          if (signal.aborted) return onAbort();
          signal.addEventListener("abort", onAbort, { once: true });
          child.stdin.on("error", () => {});
          child.stdin.end(json);
          child.on("error", (err) => reject(err));
          child.on("close", (code) => {
            signal.removeEventListener("abort", onAbort);
            if (code === 0 || signal.aborted) resolve();
            else reject(new Error(`command exited with code ${code}${stderr ? `: ${stderr.trim().slice(-300)}` : ""}`));
          });
        });
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  };
}

/**
 * POSTs the mission JSON (with the inbox URL in it) to `url` once. The system should answer
 * 2xx right away and deliver desks to the inbox as it goes; the harness waits for them.
 * Set SCHRUTE_HTTP_TOKEN to send `Authorization: Bearer <token>`.
 */
export function httpSystem(url: string): MissionSystem {
  const target = new URL(url);
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  return {
    kind: "http",
    target: `${target.origin}${target.pathname}`,
    async start(mission, _inbox, signal) {
      const body = Buffer.from(JSON.stringify(mission.json));
      const token = process.env.SCHRUTE_HTTP_TOKEN;
      await new Promise<void>((resolve, reject) => {
        const req = request(target, {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": body.length, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        }, (res) => {
          res.resume();
          res.on("end", () => ((res.statusCode ?? 500) < 300 ? resolve() : reject(new Error(`HTTP ${res.statusCode} handing over the mission`))));
        });
        req.on("error", reject);
        req.end(body);
      });
      // The system works on its own from here; keep the run open until the harness is done.
      await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
    },
  };
}
