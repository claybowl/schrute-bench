import { spawn, execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { DeskPacket, SubmittedFile } from "../types.js";
import { checkFiles, parseMeta, type Adapter, type AdapterResult } from "./types.js";

const META_FILE = "_meta.json";

async function readTree(root: string, dir = root): Promise<SubmittedFile[]> {
  const out: SubmittedFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await readTree(root, path)));
    else if (entry.isFile()) out.push({ filename: relative(root, path).split(sep).join("/"), content: await readFile(path) });
  }
  return out;
}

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
 * Runs a shell command once per desk.
 * The desk packet arrives on stdin and in $SCHRUTE_DESK_FILE; the command writes deliverables
 * into $SCHRUTE_OUT_DIR. An optional `_meta.json` there reports cost and tokens.
 */
export function commandAdapter(command: string): Adapter {
  return {
    kind: "command",
    target: command,
    async run(packet: DeskPacket, signal: AbortSignal): Promise<AdapterResult> {
      const work = await mkdtemp(join(tmpdir(), `schrute-${packet.desk.id}-`));
      const outDir = join(work, "out");
      const deskFile = join(work, "desk.json");
      await mkdir(outDir);
      const json = JSON.stringify(packet);
      await writeFile(deskFile, json);
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(command, {
            shell: true,
            detached: process.platform !== "win32",
            stdio: ["pipe", "ignore", "pipe"],
            env: { ...process.env, SCHRUTE_DESK_FILE: deskFile, SCHRUTE_OUT_DIR: outDir, SCHRUTE_DEADLINE: packet.deadline },
          });
          let stderr = "";
          child.stderr.on("data", (b: Buffer) => {
            stderr = (stderr + b.toString()).slice(-2000);
          });
          const onAbort = () => {
            killTree(child.pid);
            reject(new Error("deadline passed"));
          };
          if (signal.aborted) return onAbort();
          signal.addEventListener("abort", onAbort, { once: true });
          child.stdin.on("error", () => {}); // command may not read stdin
          child.stdin.end(json);
          child.on("error", (err) => reject(err));
          child.on("close", (code) => {
            signal.removeEventListener("abort", onAbort);
            if (code === 0) resolve();
            else reject(new Error(`command exited with code ${code}${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`));
          });
        });
        const all = await readTree(outDir);
        const metaFile = all.find((f) => f.filename === META_FILE);
        let meta = null;
        if (metaFile) {
          try {
            meta = parseMeta(JSON.parse(metaFile.content.toString("utf8")));
          } catch {
            meta = null;
          }
        }
        return { files: checkFiles(all.filter((f) => f.filename !== META_FILE)), meta };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  };
}
