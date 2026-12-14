import type { DeskMeta, DeskPacket, SubmittedFile } from "../types.js";

export interface AdapterResult {
  files: SubmittedFile[];
  meta: DeskMeta | null;
}

/** Connects the harness to the system under test. One call per desk; must stop when `signal` aborts. */
export interface Adapter {
  kind: "command" | "http";
  target: string;
  run(packet: DeskPacket, signal: AbortSignal): Promise<AdapterResult>;
}

export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_FILES = 20;

/** Normalize a submitted filename to a safe relative POSIX path, or throw. */
export function safeFilename(name: string): string {
  const parts = String(name).replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.length > 4) throw new Error(`invalid filename: ${JSON.stringify(name)}`);
  for (const p of parts) {
    if (p === ".." || p.length > 120 || /[\0:*?"<>|]/.test(p)) throw new Error(`invalid filename: ${JSON.stringify(name)}`);
  }
  return parts.join("/");
}

export function checkFiles(files: SubmittedFile[]): SubmittedFile[] {
  if (files.length > MAX_FILES) throw new Error(`too many files: ${files.length} (max ${MAX_FILES})`);
  const seen = new Set<string>();
  return files.map((f) => {
    const filename = safeFilename(f.filename);
    if (seen.has(filename)) throw new Error(`duplicate file: ${filename}`);
    seen.add(filename);
    if (f.content.length > MAX_FILE_BYTES) throw new Error(`${filename} is ${f.content.length} bytes (max ${MAX_FILE_BYTES})`);
    return { filename, content: f.content };
  });
}

export function parseMeta(value: unknown): DeskMeta | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined);
  const meta: DeskMeta = {
    costUsd: num(v.costUsd),
    inputTokens: num(v.inputTokens),
    outputTokens: num(v.outputTokens),
    agents: Array.isArray(v.agents) ? v.agents.filter((a): a is string => typeof a === "string").slice(0, 50) : undefined,
    notes: typeof v.notes === "string" ? v.notes.slice(0, 2000) : undefined,
  };
  return JSON.parse(JSON.stringify(meta)) as DeskMeta;
}
