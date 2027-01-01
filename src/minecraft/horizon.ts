import { branches, expandLoops } from "./automation.js";

export const playerRuntime = "horizon-5";
export const maxScriptLength = 4096;
// Enough for every slot of a double chest and a final verification.
export const maxScriptLines = 64;
export const scriptTimeoutMs = 75_000;
export const playerIdleMs = 30 * 60_000;

// A client upgrade can extend the command reference. Expose new verbs only
// after reviewing their effect on the linked player and the host.
export const nativeGameplay = new Set(`
  observe events input-log state looking-at entities block light blocks find-block inventory screen messages menu narration effects chat-log
  move goto jump look turn mouse-move look-at look-at-block look-at-entity
  emote break place interact use-item attack select drop hunt collect hold key mouse interact-entity release stop
  open-inventory click-slot close type type-back respawn book signedit
  wait wait-for sleep
`.trim().split(/\s+/));

export const baritoneActions = [
  "build", "pickup [ITEM ...]", "farm [RADIUS]", "follow players|entities|player NAME...|entity MOB...",
  "explore [X Z]", "goto BLOCK|Y|X Z|X Y Z", "mine [COUNT] BLOCK...", "tunnel [HEIGHT WIDTH DEPTH]",
  "axis", "surface", "thisway DISTANCE",
];
export const localCommands = new Map([
  ["help", "help [COMMAND]"],
  ["repeat", "repeat N ... end (each instruction on a separate line, up to 64 expanded lines)"],
  ["for", "for x FROM TO ... end (inclusive, ascending or descending). Use $x in the body. Nest up to four levels."],
  ["if", "if block X Y Z BLOCK [property=value] or if FIELD OP NUMBER. FIELD is health, food, time (0–23999), free (slots), count ITEM. OP is == != < <= > >=. Optional else, finish with end."],
  ["break-visible", "break-visible X Y Z BLOCK [property=value] — skip a mismatched, hidden or distant target"],
  ["place-visible", "place-visible X Y Z ITEM [--sneak] — place only in air with reachable support, otherwise skip"],
  ["goto", "goto X Y Z [--near R] [--timeout S] (Baritone)"],
  ["horizon", "horizon goto X Y Z [--near R] [--sprint] [--direct] [--timeout S]"],
  ["elytra", "elytra X Y Z [--timeout S]"],
  ["boats", "boats"],
  ["boat", "boat ID X Z [X Z ...] [--timeout S]"],
  ["baritone", "baritone ACTION --for SECONDS (1–60). Check the result after elapsed or inactive."],
]);

// Only parse arguments we interpret ourselves or need to constrain across
// commands. Horizon owns the syntax and diagnostics for native gameplay.
const integer = "-?[0-9]{1,8}";
const block = [integer, integer, integer].join(" ");
const timeout = "(?: --timeout (?:[1-9]|[1-5][0-9]|60))?";
const keys = "(w|a|s|d|space|shift|ctrl|q|e|f|[1-9]|left|right|up|down|backspace|delete|home|end)";
const guarded = new Map<string, RegExp>([
  ["break-visible", new RegExp("^" + block + " (?:minecraft:)?[a-z0-9_]+(?: [a-z_]+=[a-z0-9_]+)?$")],
  ["place-visible", new RegExp("^" + block + " (?:minecraft:)?[a-z0-9_]+(?: --sneak)?$")],
  ["boats", /^$/],
  ["boat", new RegExp("^[1-9][0-9]{0,9}(?: " + integer + " " + integer + "){1,8}" + timeout + "$")],
  ["elytra", new RegExp("^" + block + timeout + "$")],
  ["goto", new RegExp("^" + block + "(?: --near [0-9])?" + timeout + "$")],
  ["horizon", /^goto .+$/],
  ["help", /^(?:[a-z][a-z-]*)?$/],
  ["type-back", /^$/],
  ["drop", /^(?:all)?$/],
  ["key", new RegExp("^" + keys + " (down|up|tap|repeat)$")],
  ["hold", new RegExp("^" + keys + " [0-9]+(?:[.][0-9]+)?$")],
  ["click-slot", /^(?:0|[1-9][0-9]{0,2})(?: right)?(?: shift)?$/],
  ["interact", new RegExp("^" + block + "(?: |$)")],
  ["wait", /^(?:[1-9]|[1-9][0-9]|[12][0-9]{2}|300)$/],
  ["sleep", /^(?:(?:[0-9]|1[0-4])(?:[.][0-9]+)?|15)$/],
  ["wait-for", /^(?:screen |loaded\b|chat |event )/],
]);

// At the player boundary require every native verb to be in the installed
// gameplay catalog. horizon-ctl script also accepts undocumented test hooks.
export function scriptLines(script: string, native?: ReadonlyMap<string, string>): string[] {
  if (typeof script !== "string" || script.length > maxScriptLength) throw new Error("Invalid or oversized Horizon script.");
  const source = script.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (source.length > maxScriptLines) throw new Error("Use at most " + maxScriptLines + " commands per script.");
  const invalid = source.findIndex(line => /[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(line));
  if (invalid >= 0) throw new Error("Line " + (invalid + 1) + ". Invalid gameplay script.");
  const lines = expandLoops(source, maxScriptLines);
  let canClick = true;
  const commands = lines.map((raw, index) => {
    const at = "Line " + (index + 1) + ". ";
    const trimmed = raw.replace(/^ +| +$/g, "");
    const line = trimmed.startsWith("type ") ? trimmed : trimmed.replace(/ +/g, " ");
    const [name, ...args] = line.split(" ");
    if (line.startsWith("if ") || line === "else" || line === "end") {
      canClick = false;
      return line;
    }
    if (["if", "for", "repeat"].includes(name)) throw new Error(at + "Check automation syntax with help " + name + ".");
    if (native && (name === "break-visible" || name === "place-visible")) {
      const required = name === "break-visible" ? ["block", "look-at", "break"] : ["block", "place"];
      if (required.some(v => !native.has(v))) throw new Error(at + "Missing Horizon block controls.");
    }
    const rule = guarded.get(name);
    const verb = name === "horizon" ? "goto" : localCommands.has(name) ? undefined : name;
    if (!/^[a-z][a-z-]*$/.test(name)
      || (name === "type" ? !args.length : /[^a-zA-Z0-9_:.,=+~ -]/.test(line))
      || (verb && (!nativeGameplay.has(verb) || (native && !native.has(verb))))
      || (rule && !rule.test(args.join(" "))) || (name === "hold" && Number(args[1]) > 60))
      throw new Error(at + "Check the gameplay command and arguments. Use help for available commands.");
    if (name === "baritone" && (!baritoneActions.some(action => action.split(" ")[0] === args[0])
      || args.indexOf("--for") !== args.length - 2 || args.at(-2) !== "--for" || !/^(?:[1-9]|[1-5][0-9]|60)$/.test(args.at(-1)!)))
      throw new Error(at + "Use baritone ACTION --for SECONDS. See help baritone.");
    if (name === "baritone" && args[0] === "build" && args.length !== 3)
      throw new Error(at + "Use baritone build --for SECONDS with the schematic argument. File paths are not allowed.");
    if (name === "boat" || name === "elytra") {
      const values = args.slice(0, args.at(-2) === "--timeout" ? -2 : undefined).map(Number);
      if (name === "boat" && values.shift()! > 2_147_483_647) throw new Error(at + "Invalid boat entity ID.");
      if (values.some((v, i) => name === "elytra" && i === 1 ? v < -2048 || v > 2047 : Math.abs(v) > 29_999_984))
        throw new Error(at + "Travel destination outside world bounds.");
    }
    if (name === "blocks" || name === "light") {
      const p = args.map(Number);
      const cells = [0, 1, 2].reduce((n, i) => n * (Math.abs(p[i] - p[i + 3]) + 1), 1);
      if (p.length !== 6 || !p.every(Number.isSafeInteger) || cells > 256) throw new Error(at + "Survey up to 256 blocks at once.");
    }
    // A new container needs its own observation before any slot clicks.
    if (name === "click-slot" && !canClick) throw new Error(at + "Inspect the open screen before starting a slot script.");
    if (!["click-slot", "screen", "inventory", "state", "open-inventory", "wait", "sleep"].includes(name)) canClick = false;
    return line;
  });
  branches(commands);
  if (commands.join("\n").length > maxScriptLength) throw new Error("Expanded script is too long.");
  return commands;
}

export function storageClick(line: string) {
  return /^click-slot 3(?:[0-4][0-9]|5[0-3])(?: |$)/.test(line);
}
