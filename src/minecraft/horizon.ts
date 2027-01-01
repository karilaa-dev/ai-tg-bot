// Use native travel hooks between batches of horizon-ctl commands. Never
// forward commands for chat, networking, files, debug hooks or other worlds.
export const playerRuntime = "horizon-2";
export const maxScriptLength = 4096;
// Enough for every slot of a double chest and a final verification.
export const maxScriptLines = 64;
export const scriptTimeoutMs = 75_000;
export const playerIdleMs = 30 * 60_000;
const integer = "-?[0-9]{1,8}";
const number = integer + "(?:\\.[0-9]{1,6})?";
const point = [number, number, number].join(" ");
const block = [integer, integer, integer].join(" ");
const face = "(?: (?:down|up|north|south|west|east))?";
const item = "(?:minecraft:)?[a-z][a-z0-9_]{0,95}";
const duration = "(?:(?:[0-9]|1[0-4])(?:\\.[0-9]{1,3})?|15)";
const timeout = "(?: --timeout (?:[1-9]|[1-5][0-9]|60))?";
const entity = "[0-9]{1,10}";
const radius = "(?:[1-9]|[1-5][0-9]|6[0-4])";
const patterns: Record<string, string> = {
  state: "", inventory: "", screen: "", "looking-at": "", block,
  blocks: block + " " + block,
  "find-block": item + "(?: " + radius + ")?",
  entities: "(?:" + radius + "(?: " + item + ")?)?",
  boats: "", boat: "[1-9][0-9]{0,9}(?: " + integer + " " + integer + "){1,8}" + timeout,
  elytra: block + timeout,
  goto: block + "(?: --near [0-9])?" + timeout,
  move: "(?:forward|back|left|right) " + duration + "(?: --sprint)?(?: --sneak)?(?: --jump)?",
  jump: "", look: number + " " + number, "look-at": "(?:" + point + "|block " + block + face + "|entity " + entity + ")",
  turn: number + " " + number + "(?: --over " + duration + ")?",
  hold: "(?:w|a|s|d|space|shift|ctrl) " + duration,
  select: "(?:[1-9]|" + item + ")", "use-item": "(?:--hold " + duration + ")?",
  break: block + timeout, place: block + "(?: --item " + item + ")?(?: --sneak)?",
  interact: block + face + "(?: --sneak)?", "interact-entity": entity,
  attack: entity, hunt: entity + timeout, collect: "(?:[1-9]|1[0-6])?",
  "open-inventory": "", "click-slot": "[0-9]{1,3}(?: right| shift)?", close: "",
  wait: "(?:[1-9]|[1-9][0-9]|[12][0-9]{2}|300)", sleep: duration,
};
const allowed = new Map(Object.entries(patterns).map(([name, args]) => [name, new RegExp("^(?:" + args + ")$")]));

// Check the complete plan before moving. The same check runs at the player
// boundary. Whitespace is canonical so error line numbers match Terra's input.
export function scriptLines(script: string): string[] {
  if (typeof script !== "string" || script.length > maxScriptLength) throw new Error("Invalid or oversized Horizon script.");
  const lines = script.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (lines.length > maxScriptLines) throw new Error("Use at most " + maxScriptLines + " commands per script.");
  let canClick = true;
  return lines.map((raw, index) => {
    const line = raw.replace(/ +/g, " ").replace(/^ | $/g, "");
    const [name, ...args] = line.split(" ");
    const at = "Line " + (index + 1) + ". ";
    if (/[^a-z0-9_:. -]/.test(line) || !allowed.get(name)?.test(args.join(" ")))
      throw new Error(at + "Use a supported Horizon gameplay command and check its arguments.");
    if (name === "boat" || name === "elytra") {
      const values = args.slice(0, args.at(-2) === "--timeout" ? -2 : undefined).map(Number);
      if (name === "boat" && values.shift()! > 2_147_483_647) throw new Error(at + "Invalid boat entity ID.");
      if (values.some((v, i) => name === "elytra" && i === 1 ? v < -2048 || v > 2047 : Math.abs(v) > 29_999_984))
        throw new Error(at + "Travel destination outside world bounds.");
    }
    if (name === "blocks") {
      const p = args.map(Number);
      const cells = [0, 1, 2].reduce((n, i) => n * (Math.abs(p[i] - p[i + 3]) + 1), 1);
      if (cells > 256) throw new Error(at + "Survey up to 256 blocks at once.");
    }
    // A new container needs its own observation before any slot clicks.
    if (name === "click-slot" && !canClick) throw new Error(at + "Inspect the open screen before starting a slot script.");
    if (!["click-slot", "screen", "inventory", "state", "open-inventory", "wait", "sleep"].includes(name)) canClick = false;
    return line;
  });
}

export function storageClick(line: string) {
  return /^click-slot 3(?:[0-4][0-9]|5[0-3])(?: |$)/.test(line);
}
