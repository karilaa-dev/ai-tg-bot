import { PlayerIcon } from "./toybox.js";
import { useMinecraftReads } from "./minecraft-reads.js";
import { useEffect, useState } from "react";
import { IconBackpack, IconCheck, IconCopy, IconHeartFilled, IconMeat } from "@tabler/icons-react";
import type { Observation, PlayerInventory } from "../../../minecraft/types.js";
import { useMinecraftStrings } from "./minecraft-strings.js";

export function dimensionName(id: string) {
  const path = id.slice(id.lastIndexOf(":") + 1);
  if (path === "the_nether") return "Nether";
  return path.replace(/[_./-]+/g, " ").trim().replace(/\b\w/g, c => c.toUpperCase()) || "—";
}

export function Location({ last }: { last: Pick<Observation, "dimension" | "position"> }) {
  const t = useMinecraftStrings();
  const [copied, setCopied] = useState("");
  const world = dimensionName(last.dimension);
  const coords = last.position.join(" ");
  const label = world + " · " + coords;
  const done = copied === label;
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button type="button" className="mc-coordinate" title={t.copyPosition + " · " + label}
    aria-label={t.copyPosition + " · " + label} onClick={async () => {
      try {
        await navigator.clipboard.writeText(coords);
        setCopied(label);
      } catch { /* Coordinates remain selectable if clipboard access isn't available. */ }
    }}>
    <span className="mc-world" data-world={world}>{world}</span>
    <span className="mc-axes">
      {last.position.map((n, i) => <span className="mc-axis" key={i}><small>{"XYZ"[i]}</small>{n}</span>)}
    </span>
    {done ? <IconCheck size={14} className="mc-copied" /> : <IconCopy size={14} className="mc-copy" />}
  </button>;
}

type Icons = Record<string, string>;
export function useTextures(view: "server" | "hud" | "inventory", key: string | undefined) {
  const api = useMinecraftReads();
  const [icons, setIcons] = useState<Icons>({});
  useEffect(() => {
    if (key === undefined) return;
    const controller = new AbortController();
    void api.json<Icons>(api.endpoint + "/textures?view=" + view, { signal: controller.signal }).then(items => {
      if (!controller.signal.aborted) setIcons(previous => ({ ...previous, ...items }));
    }).catch(() => { /* Keep the counts and labels usable without the client archive. */ });
    return () => controller.abort();
  }, [api, view, key]);
  return icons;
}

export function Vitals({ last }: { last: Observation }) {
  const icons = useTextures("hud", "vanilla");
  const t = useMinecraftStrings();
  return <div className="mc-vitals">
    <span title={t.health} aria-label={t.health + " " + last.health}>
      {icons.hud_health ? <PlayerIcon png={icons.hud_health} className="mc-hud-icon" /> : <IconHeartFilled size={18} />}{Math.ceil(last.health)}
    </span>
    <span title={t.food} aria-label={t.food + " " + last.food}>
      {icons.hud_food ? <PlayerIcon png={icons.hud_food} className="mc-hud-icon" /> : <IconMeat size={18} />}{last.food}
    </span>
    <span title={t.slots} aria-label={t.slots + " " + last.used}><IconBackpack size={16} />{last.used}/36</span>
  </div>;
}

const itemName = (id: string) => id.replace("minecraft:", "").replaceAll("_", " ").replace(/\b\w/g, c => c.toUpperCase());
function Texture({ item, enchanted, icons }: { item: string; enchanted?: boolean; icons: Icons }) {
  const id = item.replace(/^minecraft:/, "");
  if (!Object.hasOwn(icons, id)) return id.startsWith("slot_") ? null
    : <span className="mc-missing">{itemName(id).split(" ").map(s => s[0]).join("").slice(0,3)}</span>;
  return <PlayerIcon key={id} png={icons[id]} className={enchanted ? "mc-texture mc-enchanted" : "mc-texture"} />;
}
const placeholders: Record<number,string> = { 5:"helmet", 6:"chestplate", 7:"leggings", 8:"boots", 45:"shield" };

export function InventoryViewer({ inventory, online }: { inventory?: PlayerInventory; online: boolean }) {
  const t = useMinecraftStrings();
  const [picked, pick] = useState<number>();
  const itemIds = inventory && [...new Set(inventory.slots.map(slot => slot.item))].sort().join(",");
  const icons = useTextures("inventory", itemIds);
  if (!inventory) return <div className="mc-empty"><IconBackpack size={34} /><p>{t.empty}</p></div>;
  const map = new Map(inventory.slots.map(s => [s.slot, s]));
  const held = 36 + inventory.selected;
  const active = (picked === undefined ? undefined : map.get(picked)) ?? map.get(held) ?? inventory.slots[0];
  const slots = (start: number, count: number) => Array.from({ length: count }, (_, i) => {
    const slot = start + i;
    const stack = map.get(slot);
    const remaining = stack?.damage && stack.maxDamage && stack.maxDamage > 0
      ? Math.max(0, Math.min(1, 1 - stack.damage / stack.maxDamage)) : undefined;
    const title = (stack ? (stack.name ?? itemName(stack.item)) + " × " + stack.count : t.emptySlot) + " · #" + slot;
    return <button type="button" key={slot} className="mc-slot" disabled={!stack} title={title} aria-label={title}
      data-held={slot === held} aria-pressed={slot === active?.slot}
      onClick={() => pick(slot)}>
      {!stack && placeholders[slot] && <Texture icons={icons} item={"slot_" + placeholders[slot]} />}
      {stack && <><Texture icons={icons} item={stack.item} enchanted={stack.enchanted || stack.item.includes("enchanted_")} />{stack.count > 1 && <b>{stack.count}</b>}</>}
      {remaining !== undefined && <span className="mc-wear" aria-hidden="true"><span style={{ width: remaining * 100 + "%", background: "hsl(" + Math.round(remaining * 120) + " 100% 50%)" }} /></span>}
    </button>;
  });
  return <div className="mc-inventory">
    <div className="mc-panel">
      <div className="mc-gear" aria-label={t.equipment} role="group">{slots(5,4)}{slots(45,1)}</div>
      <div className="mc-grid" aria-label={t.inventory} role="group">{slots(9,27)}</div>
      <div className="mc-hotbar" aria-label={t.hotbar} role="group">{slots(36,9)}</div>
    </div>
    {active ? <section className="mc-stack"><Texture icons={icons} item={active.item} enchanted={active.enchanted} /><div>
      <strong>{active.name || itemName(active.item)} × {active.count}</strong>
      <p>{active.item} · #{active.slot}{active.slot === held && " · " + t.held}</p>
      <p>{t.total} · {inventory.slots.filter(s => s.item === active.item).reduce((sum, s) => sum + s.count, 0)}
        {active.damage !== undefined && " · " + t.damage + " " + active.damage + (active.maxDamage ? "/" + active.maxDamage : "")}</p>
    </div></section> : <p className="chat-muted">{t.empty}</p>}
    {!online && <time className="mc-inv-seen" dateTime={new Date(inventory.at).toISOString()}>
      {t.seen} · {new Date(inventory.at).toLocaleString()}
    </time>}
  </div>;
}
