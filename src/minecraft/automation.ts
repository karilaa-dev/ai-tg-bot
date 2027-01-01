// Expand numeric loops before validating gameplay commands. World and chat
// data can select a branch, but can never become part of a command.
export function expandLoops(source: string[], limit: number) {
  const lines: string[] = [];
  function visit(start: number, vars: Map<string, number>, depth: number): number {
    const first = lines.length;
    for (let i = start; i < source.length; i++) {
      const at = "Line " + (i + 1) + ". ";
      const line = source[i].replace(/^ +| +$/g, "");
      if (depth && line === "end") {
        if (first === lines.length) throw new Error(at + "Empty block.");
        return i;
      }
      const loop = /^for +([a-z]) +(-?\d{1,8}) +(-?\d{1,8})$/.exec(line);
      const repeat = /^repeat +(\d{1,2})$/.exec(line);
      if (loop || repeat) {
        const from = loop ? Number(loop[2]) : 1;
        const to = Number(loop ? loop[3] : repeat![1]);
        if (depth >= 4 || (loop && vars.has(loop[1])) || (repeat && !to) || Math.abs(from - to) >= limit)
          throw new Error(at + "Check loop bounds, variable and nesting (up to four levels).");
        const scope = new Map(vars);
        const body = i + 1;
        for (let n = from; ; n += from < to ? 1 : -1) {
          if (loop) scope.set(loop[1], n);
          i = visit(body, scope, depth + 1);
          if (n === to) break;
        }
        continue;
      }
      // Leave if/else structure in the script for the player. Recurse so
      // that each end closes its own block even in a nested numeric loop.
      if (lines.length >= limit) throw new Error(at + "Use at most " + limit + " lines after expanding loops.");
      lines.push(line.replace(/\$([a-z])\b/g, (token, key) => vars.has(key) ? String(vars.get(key)) : token));
      if (line.startsWith("if ")) {
        if (depth >= 4) throw new Error(at + "Nest at most four levels.");
        i = visit(i + 1, vars, depth + 1);
        if (lines.length >= limit) throw new Error(at + "Use at most " + limit + " lines after expanding loops.");
        lines.push("end");
      }
    }
    if (depth) throw new Error("Missing end.");
    return source.length;
  }
  visit(0, new Map(), 0);
  return lines;
}

const item = "(?:minecraft:)?[a-z0-9_]+";
const blockTest = new RegExp("^if block (-?\\d{1,8} -?\\d{1,8} -?\\d{1,8}) (" + item + ")(?: ([a-z_]+=[a-z0-9_]+))?$");
const numberTest = new RegExp("^if (health|food|time|free|count (" + item + ")) (==|!=|<=|>=|<|>) (\\d{1,8})$");
const id = (value: string) => value.includes(":") ? value : "minecraft:" + value;
type Observation = Record<string, unknown>;

export function condition(line: string) {
  const block = blockTest.exec(line);
  if (block) return {
    command: "block " + block[1],
    test(row: Observation) {
      if (row.loaded !== true || typeof row.block !== "string" || typeof row.state !== "string") return;
      return row.block === id(block![2]) && (!block![3] || row.state.split(/[\[\],]/).includes(block![3]));
    },
  };
  const numeric = numberTest.exec(line);
  if (!numeric) throw new Error("Use if block X Y Z BLOCK [property=value] or if food|health|time|free|count ITEM OP NUMBER.");
  const [, field, name, op, target] = numeric;
  const n = Number(target);
  return {
    command: name || field === "free" ? "inventory" : "state",
    test(row: Observation) {
      let actual: unknown;
      if (name) {
        if (!row.counts || typeof row.counts !== "object") return;
        actual = (row.counts as Observation)[id(name)] ?? 0;
      } else if (field === "free") {
        if (!Array.isArray(row.hotbar) || !Array.isArray(row.main)) return;
        actual = 36 - [...row.hotbar, ...row.main].filter(s => s.item).length;
      } else if (field === "time") actual = (row.time as Observation)?.time_of_day;
      else actual = (row.player as Observation)?.[field];
      if (typeof actual !== "number" || !Number.isFinite(actual)) return;
      switch (op) {
        case "<": return actual < n;
        case "<=": return actual <= n;
        case ">": return actual > n;
        case ">=": return actual >= n;
        case "==": return actual === n;
        case "!=": return actual !== n;
      }
    },
  };
}

// Preflight every branch, including skipped ones. Each jump points to the
// first instruction to execute after the skipped part of the block.
export function branches(lines: string[]) {
  const jumps = new Map<number, number>();
  const stack: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (line.startsWith("if ")) {
      condition(line);
      stack.push(i);
    } else if (line === "else" || line === "end") {
      const start = stack.pop();
      if (start === undefined || start === i - 1 || line === "else" && lines[start] === "else")
        throw new Error("Line " + (i + 1) + ". Unexpected " + line + ".");
      jumps.set(start, i + 1);
      if (line === "else") stack.push(i);
    }
  }
  if (stack.length) throw new Error("Missing end.");
  return jumps;
}
