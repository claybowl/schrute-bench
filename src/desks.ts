import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEPT_CODES, type Desk } from "./types.js";
import { packageRoot } from "./paths.js";

export function loadDesks(dir = join(packageRoot(), "desks")): Desk[] {
  const desks: Desk[] = [];
  for (const folder of readdirSync(dir).sort()) {
    const path = join(dir, folder);
    if (!statSync(path).isDirectory()) continue;
    for (const file of readdirSync(path).sort()) {
      if (/^L\d\d\.json$/.test(file)) desks.push(JSON.parse(readFileSync(join(path, file), "utf8")) as Desk);
    }
  }
  return desks.sort((a, b) => DEPT_CODES.indexOf(a.dept) - DEPT_CODES.indexOf(b.dept) || a.level - b.level);
}

export type Selection =
  | { mode: "full" }
  | { mode: "dept"; dept: string }
  | { mode: "level"; level: number }
  | { mode: "desks"; ids: string[] };

export function selectDesks(all: Desk[], sel: Selection): Desk[] {
  switch (sel.mode) {
    case "full":
      return [...all];
    case "dept": {
      const out = all.filter((d) => d.dept === sel.dept.toUpperCase());
      if (!out.length) throw new Error(`unknown department: ${sel.dept} (expected one of ${DEPT_CODES.join(", ")})`);
      return out;
    }
    case "level": {
      const out = all.filter((d) => d.level === sel.level);
      if (!out.length) throw new Error(`no desks at level ${sel.level} (expected 1-10)`);
      return out;
    }
    case "desks": {
      const byId = new Map(all.map((d) => [d.id, d]));
      return sel.ids.map((id) => {
        const d = byId.get(id);
        if (!d) throw new Error(`unknown desk: ${id}`);
        return d;
      });
    }
  }
}

/** Upstream desks of `desk` that are part of the selected set. */
export function upstreamInSet(desk: Desk, selected: Set<string>): string[] {
  return desk.upstreamDeskIds.filter((id) => selected.has(id));
}

/**
 * Longest chain of time budgets through the selected desks, in minutes.
 * This is the shortest possible wall time for a run when every desk takes its full budget.
 */
export function criticalPathMin(desks: Desk[]): number {
  const selected = new Set(desks.map((d) => d.id));
  const byId = new Map(desks.map((d) => [d.id, d]));
  const memo = new Map<string, number>();
  const visit = (id: string, stack: Set<string>): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (stack.has(id)) throw new Error(`desk graph has a cycle through ${id}`);
    stack.add(id);
    const d = byId.get(id)!;
    const ups = upstreamInSet(d, selected);
    const finish = d.timeBudgetMin + Math.max(0, ...ups.map((u) => visit(u, stack)));
    stack.delete(id);
    memo.set(id, finish);
    return finish;
  };
  return Math.max(0, ...desks.map((d) => visit(d.id, new Set())));
}
