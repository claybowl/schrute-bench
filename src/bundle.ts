/**
 * A result bundle is a folder anyone can re-check:
 *   run.json        what was released when, what came back, hashes of every file
 *   files/<desk>/   the deliverables exactly as returned
 *   judging.json    every judge's verdict per desk
 *   results.json    the summary (recomputable from the two above)
 *   manifest.json   sha256 of every other file, and one hash over them all
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Desk, JudgingRecord, RunRecord, SubmittedFile } from "./types.js";
import { upstreamInSet } from "./desks.js";
import type { UpstreamWork } from "./judges.js";

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/**
 * Written by a maintainer after re-grading a sample of desks with the pinned judge. It sits beside
 * the bundle but outside its hash, and submitters may not add it (CI rejects it).
 */
export const VERIFICATION_FILE = "verification.json";

export interface Manifest {
  files: Record<string, string>;
  bundleSha256: string;
}

async function walk(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(root, p)));
    else if (e.isFile()) out.push(relative(root, p).split(sep).join("/"));
  }
  return out.sort();
}

export async function computeManifest(dir: string): Promise<Manifest> {
  const files: Record<string, string> = {};
  for (const rel of await walk(dir)) if (rel !== "manifest.json" && rel !== VERIFICATION_FILE) files[rel] = sha256(await readFile(join(dir, rel)));
  const bundleSha256 = sha256(Object.entries(files).map(([k, v]) => `${v}  ${k}\n`).join(""));
  return { files, bundleSha256 };
}

const writeJson = (path: string, value: unknown) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);

export async function writeManifest(dir: string): Promise<Manifest> {
  const manifest = await computeManifest(dir);
  await writeJson(join(dir, "manifest.json"), manifest);
  return manifest;
}

export async function writeRunBundle(dir: string, run: RunRecord, files: Map<string, SubmittedFile[]>): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [deskId, list] of files) {
    for (const f of list) {
      const path = join(dir, "files", deskId, ...f.filename.split("/"));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, f.content);
    }
  }
  await writeJson(join(dir, "run.json"), run);
  await writeManifest(dir);
}

export async function readRun(dir: string): Promise<RunRecord> {
  return JSON.parse(await readFile(join(dir, "run.json"), "utf8")) as RunRecord;
}

export async function readDeskFiles(dir: string, run: RunRecord, deskId: string): Promise<SubmittedFile[]> {
  const rec = run.desks.find((d) => d.deskId === deskId);
  if (!rec) return [];
  return Promise.all(rec.files.map(async (f) => ({ filename: f.filename, content: await readFile(join(dir, "files", deskId, ...f.filename.split("/"))) })));
}

/** The work each upstream desk in the run handed to `desk`, for the judge. */
export async function readUpstream(dir: string, run: RunRecord, desk: Desk, all: Map<string, Desk>): Promise<UpstreamWork[]> {
  const selected = new Set(run.desks.map((d) => d.deskId));
  return Promise.all(
    upstreamInSet(desk, selected).map(async (id) => {
      const rec = run.desks.find((d) => d.deskId === id)!;
      const delivered = rec.status === "submitted" || rec.status === "late";
      return { deskId: id, title: all.get(id)?.title ?? id, delivered, files: delivered ? await readDeskFiles(dir, run, id) : [] };
    }),
  );
}

export async function readJudging(dir: string): Promise<JudgingRecord | null> {
  const path = join(dir, "judging.json");
  return existsSync(path) ? (JSON.parse(await readFile(path, "utf8")) as JudgingRecord) : null;
}

export async function writeJudging(dir: string, judging: JudgingRecord, results: unknown): Promise<Manifest> {
  await writeJson(join(dir, "judging.json"), judging);
  await writeJson(join(dir, "results.json"), results);
  return writeManifest(dir);
}
