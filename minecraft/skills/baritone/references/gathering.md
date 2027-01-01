# Gathering and farming

## Mine and pick up

`baritone mine COUNT BLOCK` counts stock **already held**. For blocks that drop themselves, if holding 12 logs and asked for 24 more, target 36. Targets are 1–2304. Omit COUNT only for authorized continuous work. Never target ore or ancient debris.

```
select diamond_axe
baritone mine 36 mangrove_log --for 40
inventory
entities 10 minecraft:item
```

Only listed blocks are permitted for mining. The bot cannot pillar up, clear arbitrary obstacles or explore for resources during `mine`. If immediately inactive, check stock, local targets and reachable faces. A block type can occur in player structures. For specific trees, batch inspected coordinates with `break-visible` and move before retrying hidden faces. Keep a safe way down.

Use `baritone pickup mangrove_log --for 8` for known drops. Without item names pickup targets all items. `collect 6` also gathers unrelated items. Check ownership and leave intentional handoffs alone. Verify inventory and rescan.

## Harvest and replant

Inspect the field and put the right seeds or produce in the hotbar. Always supply a 1–64 block radius from the starting position. Omitting it removes the distance filter. Use native farm only if all supported crops and bare farmland inside the area are in scope. Available seeds determine what gets planted.

```
baritone farm 6 --for 45
blocks 10 65 20 17 65 27
inventory
entities 10 minecraft:item
```

Substitute the actual field coordinates. Check for mature crops, exposed soil, young replants and drops. Continue while making progress. Wheat, carrots and potatoes mature at `age=7`. Beetroots and nether wart mature at `age=3`. For mixed plots needing exact crop identity, batch Horizon edits. Example for a verified wheat row in reach with seeds available.

```
for x 10 13
  if block $x 65 20 wheat age=7
    break $x 65 20
    select wheat_seeds
    interact $x 64 20 up
  end
end
wait 5
blocks 10 65 20 13 65 20
entities 10 minecraft:item
inventory
```

After interruption replant exposed cells first. Do not create farmland without permission.

## Tunnel

`baritone tunnel HEIGHT WIDTH DEPTH --for SECONDS` can break unrelated blocks including containers. Use only for authorized excavation. Verify the facing, starting cross-section and full path for structures, fluids and drops first. Height is 2–16, width 1–16 and depth 1–256. The starting slice counts, so H × W × (D + 1) must fit 4,096 cells. Without dimensions digging continues forward until stopped. Expect no bridging or torch placement. The ore rule still applies.
