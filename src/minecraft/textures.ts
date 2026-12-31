import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { unzipSync, type Unzipped } from "fflate";
import { PNG } from "pngjs";

// Java Edition 26.4.1 from Mojang's version manifest. Never execute the JAR.
// Keep only vanilla icon resources in memory. No pack, CDN or public game archive.
const client = "https://piston-data.mojang.com/v1/objects/c51ee711a01fe08367403248f57ab6be85b372ac/client.jar";
const digest = "32a48281531d930e37901a7dda4bfa945f4ad92cbd3bd00308bfcc63a52809a1";
// Front-face UVs for entity-backed inventory models, in client texture pixels.
const heads: Record<string, [string, number, number, number, number]> = {
  creeper_head: ["creeper/creeper", 8, 8, 8, 8],
  dragon_head: ["enderdragon/dragon", 128, 46, 16, 16],
  piglin_head: ["piglin/piglin", 8, 8, 10, 8],
  player_head: ["player/wide/steve", 8, 8, 8, 8],
  skeleton_skull: ["skeleton/skeleton", 8, 8, 8, 8],
  wither_skeleton_skull: ["skeleton/wither_skeleton", 8, 8, 8, 8],
  zombie_head: ["zombie/zombie", 8, 8, 8, 8],
};
const prefix = "assets/minecraft/";
const path = (name: string) => prefix + "textures/" + name + ".png";
const skins = new Set(Object.values(heads).map(([skin]) => path("entity/" + skin)));
async function resources(file?: string) {
  const bytes = file ? await readFile(file) : await download();
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("Unexpected Java client");
  return unzipSync(bytes, { filter: ({name}) => name.startsWith(prefix) && (
    /^textures\/(item|block|entity\/chest|gui\/sprites\/container\/slot)\/[a-z0-9_]+\.png$/.test(name.slice(prefix.length))
    || /^textures\/entity\/(shield\/shield_base_nopattern|banner\/banner_base|decorated_pot\/decorated_pot_(base|side)|copper_golem\/copper_golem(_exposed|_weathered|_oxidized)?)\.png$/.test(name.slice(prefix.length))
    || /^textures\/gui\/sprites\/hud\/(heart\/(container|full)|food_(empty|full))\.png$/.test(name.slice(prefix.length))
    || name === path("misc/unknown_server")
    || skins.has(name)
    || /^(items|models\/(item|block))\/[a-z0-9_]+\.json$/.test(name.slice(prefix.length))) });
}
async function download() {
  const res = await fetch(client, { redirect: "error", signal: AbortSignal.timeout(45000) });
  if (!res.ok || Number(res.headers.get("Content-Length")) !== 42629497) throw new Error("Unable to load Java client");
  return new Uint8Array(await res.arrayBuffer());
}
const pixel = (tex: PNG, u: number, v: number) => (Math.floor(v * tex.width) * tex.width + Math.floor(u * tex.width)) * 4;
function cube(side: PNG, top: PNG, front: PNG, green: boolean) {
  const icon = new PNG({ width: 32, height: 32 });
  for (let i = 0; i < 1024; i++) {
    const x = (i % 32 + .5 - 16) / 15, y = (Math.floor(i / 32) + .5) / 8;
    if (Math.abs(x) >= 1 || y < Math.abs(x) || y >= 4 - Math.abs(x)) continue;
    const upper = y < 2 - Math.abs(x);
    const face = upper ? top : x < 0 ? front : side;
    const src = upper ? pixel(face, (y+x)/2, (y-x)/2) : pixel(face, x < 0 ? 1+x : x, (y-2+Math.abs(x))/2);
    const light = upper ? 1 : x < 0 ? .87 : .68;
    for (let channel = 0; channel < 3; channel++)
      icon.data[i*4+channel] = face.data[src+channel]*light*(green && upper ? [.55, .8, .34][channel] : 1);
    icon.data[i*4+3] = face.data[src+3];
  }
  return icon;
}
function chest(sheet: PNG) {
  const face = (x: number, lid = false) => {
    const size = sheet.width / 64;
    const out = new PNG({ width: 28, height: 28 });
    for (let i = 0; i < 28*28; i++) {
      const y = Math.floor(i / 28);
      const yy = lid ? y : y < 10 ? 37-y : 113-y;
      const src = (Math.floor(yy*size/2) * sheet.width + Math.floor((x+i%28)*size/2))*4;
      sheet.data.copy(out.data, i*4, src, src+4);
    }
    return out;
  };
  const front = face(28);
  for (let y = 7; y <= 14; y++) for (let x = 12; x < 16; x++) front.data.writeUInt32BE(x===15 ? 0x989898ff : 0xd2d2d2ff, (y*28+x)*4);
  return cube(face(0), face(28,true), front, false);
}
const special: Record<string,string> = {
  crossbow: "item/crossbow_standby", debug_stick: "item/stick", enchanted_golden_apple: "item/golden_apple",
  heavy_weighted_pressure_plate: "block/iron_block", light_weighted_pressure_plate: "block/gold_block", magma_block: "block/magma",
  light: "item/light_15", test_block: "block/test_block_start", snow_block: "block/snow", sticky_piston: "block/piston_top_sticky",
  suspicious_gravel: "block/suspicious_gravel_0", suspicious_sand: "block/suspicious_sand_0", tipped_arrow: "item/tipped_arrow_base",
  trial_spawner: "block/trial_spawner_side_inactive", chest:"entity/chest/normal", trapped_chest:"entity/chest/trapped", ender_chest:"entity/chest/ender",
  clock:"item/clock_00", compass:"item/compass_16", recovery_compass:"item/recovery_compass_16", water:"block/water_still",
  lava:"block/lava_still", glass_pane:"block/glass", dried_kelp_block:"block/dried_kelp_side" };

// Use the item's own model to resolve shared textures (e.g. slabs and stairs).
function modelTexture(files: Unzipped, id: string) {
  const item = files[prefix + "items/" + id + ".json"];
  if (!item) return;
  const json = (data: Uint8Array) => JSON.parse(Buffer.from(data).toString());
  const model = json(item).model?.model;
  if (typeof model !== "string") return;
  const definition = files[prefix + "models/" + model.replace("minecraft:", "") + ".json"];
  if (!definition) return;
  const t = json(definition).textures;
  const texture = t?.layer0 ?? t?.all ?? t?.side ?? t?.texture ?? t?.wall ?? t?.wool ?? t?.up ?? t?.particle;
  return typeof texture === "string" ? texture.replace("minecraft:", "") : undefined;
}

function render(files: Unzipped, id: string) {
  if (id === "unknown_server") return files[path("misc/unknown_server")];
  const texture = (name: string) => PNG.sync.read(Buffer.from(files[path(name)]));
  if (id === "hud_health" || id === "hud_food") {
    // Java draws the fill over a separate sprite containing the black outline.
    const hud = "gui/sprites/hud/";
    const icon = texture(hud + (id === "hud_health" ? "heart/container" : "food_empty"));
    const fill = texture(hud + (id === "hud_health" ? "heart/full" : "food_full"));
    for (let i = 0; i < fill.data.length; i += 4) {
      if (fill.data[i + 3]) fill.data.copy(icon.data, i, i, i + 4);
    }
    return PNG.sync.write(icon);
  }
  const slot = /^slot_(helmet|chestplate|leggings|boots|shield)$/.exec(id);
  if (slot) return files[path("gui/sprites/container/slot/" + slot[1])];
  if (!files[prefix + "items/" + id + ".json"]) return;
  if (Object.hasOwn(heads, id)) {
    const [skin, x, y, width, height] = heads[id];
    const face = new PNG({ width, height });
    PNG.bitblt(texture("entity/" + skin), face, x, y, width, height, 0, 0);
    return PNG.sync.write(face);
  }
  if (id === "decorated_pot") {
    const icon = new PNG({ width: 18, height: 18 });
    PNG.bitblt(texture("entity/decorated_pot/decorated_pot_base"), icon, 8, 8, 8, 3, 5, 0);
    PNG.bitblt(texture("entity/decorated_pot/decorated_pot_side"), icon, 0, 0, 14, 15, 2, 3);
    return PNG.sync.write(icon);
  }
  const statue = /^(?:waxed_)?(?:(exposed|weathered|oxidized)_)?copper_golem_statue$/.exec(id);
  if (statue) {
    const sheet = texture("entity/copper_golem/copper_golem" + (statue[1] ? "_" + statue[1] : ""));
    const icon = new PNG({ width: 12, height: 12 });
    PNG.bitblt(sheet, icon, 10, 10, 8, 5, 2, 0);
    PNG.bitblt(sheet, icon, 6, 21, 7, 6, 2, 5);
    return PNG.sync.write(icon);
  }
  if (id === "shield") {
    const icon = new PNG({ width: 24, height: 24 });
    PNG.bitblt(texture("entity/shield/shield_base_nopattern"), icon, 1, 1, 12, 22, 6, 1);
    return PNG.sync.write(icon);
  }
  if (id.endsWith("_banner")) {
    const icon = new PNG({ width: 44, height: 44 });
    PNG.bitblt(texture("entity/banner/banner_base"), icon, 1, 1, 20, 40, 12, 2);
    const wool = texture("block/" + id.replace(/_banner$/, "_wool"));
    for (let pixel = 0; pixel < icon.width * icon.height; pixel++) {
      for (let channel = 0; channel < 3; channel++) {
        icon.data[pixel * 4 + channel] *= wool.data[(pixel % wool.width) * 4 + channel] / 255;
      }
    }
    return PNG.sync.write(icon);
  }
  const copper = /^(?:waxed_)?(?:(exposed|weathered|oxidized)_)?copper_chest$/.exec(id);
  const base = id.replace(/^waxed_/, "");
  const keys = [copper ? "entity/chest/copper" + (copper[1] ? "_" + copper[1] : "") : undefined,
    special[id], "item/" + id, "block/" + base, "block/" + base + "_side", modelTexture(files,id),
    "block/" + base + "_front", "block/" + base + "_top", "block/" + base + "_head_up"];
  const key = keys.find(k => k && files[path(k)]);
  if (!key) return;
  const image = texture(key);
  if (key.startsWith("entity/")) return PNG.sync.write(chest(image));
  if (key.startsWith("block/") && (!image.data.some((c, i) => i%4 === 3 && c !== 255) || /glass|leaves|ice|slime_block/.test(id))) {
    const name = key.replace(/_(side|front|top)$/, "");
    const face = (suffix: string) => files[path(name + suffix)] ? texture(name + suffix) : image;
    return PNG.sync.write(cube(face("_side"), face("_top"), face("_front"), /grass_block|leaves/.test(id)));
  }
  if (image.height <= image.width) return files[path(key)];
  const frame = new PNG({ width: image.width, height: image.width });
  PNG.bitblt(image, frame, 0, 0, image.width, image.width, 0, 0);
  return PNG.sync.write(frame);
}

export class MinecraftTextures {
  private loading?: Promise<Unzipped>;
  private retry = 0;
  private icons = new Map<string, Uint8Array>();
  constructor(private jar?: string) {}
  async get(id: string) {
    if (!/^[a-z0-9_]{1,100}$/.test(id)) return;
    const cached = this.icons.get(id);
    if (cached) return cached;
    if (Date.now() < this.retry) return;
    const files = await (this.loading ??= resources(this.jar).catch(() => {
      this.retry = Date.now() + 60000;
      this.loading = undefined;
      throw new Error("Could not read the 26.4.1 Minecraft client textures.");
    }));
    const data = render(files, id);
    if (data) this.icons.set(id, data);
    return data;
  }
}
