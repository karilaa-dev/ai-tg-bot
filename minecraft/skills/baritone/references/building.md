# Build from a schematic

Use the native builder for ordinary placements. Get the private file ID from `mc_status`. Check materials with `mc_read` or `mc_storage`, then sample `mc_read` with `view` set to `blocks`. Confirm the approved origin, orientation and footprint. Relative [0,0,0] maps to `origin`. Sponge offsets are included in reported positions and may be negative. Use the paste origin without adding the offset again. Vanilla structures use the first palette variant.

Supported files are .litematic, Sponge .schem, vanilla .nbt structures and MCEdit .schematic. MCEdit uses numeric IDs and ignores data variants. Convert variants first. There is no interactive Litematica placement, rotation or mirroring. Resolve overlapping non-air regions or incompatible block states before retrying.

Use `mc_play` with actual task, generation and file values. This example selects the bottom course.

```json
{
  "task": "hall",
  "generation": 3,
  "schematic": {
    "id": "01941f92-c409-7000-a7d0-2ea835a592e1",
    "origin": [130, 64, -22],
    "box": {"from": [0, 0, 0], "to": [11, 0, 9]}
  },
  "script": "baritone build --for 50\nwait 6\ninventory"
}
```

Use one build per script, outside loops. Limit each selection to 4,096 non-air blocks within 65,536 cells and 128 per axis. A small supported build can omit `box`. Baritone works bottom-up on wide spans. For walls or roofs with difficult access, select one Y level at a time. Keep the origin fixed and change both inclusive relative Y bounds. Stand on a completed course before working higher. Crouching lowers eye height. Check visible supports and keep a safe exit. Pathfinding cannot add temporary steps. Only place scaffolding in scope and plan its removal.

Compare `matched` with `total` even if `inactive`. Read `samples`.

- `paused` often means missing hotbar stock. Check slots 0–8 and refill them from main inventory before resuming.
- `stalled` means six seconds without progress. Shuffling one cell does not count. Move to another stand or select a smaller supported section.
- `missing` means air remains. Check supports and supplies. For `unloaded` move closer. After resolving the cause, rerun the same selection to fill gaps.
- `occupied` includes wrong-facing blocks. Compare `wanted` and `found`, including properties. The builder preserves existing blocks. Use Horizon for authorized repairs.

Scan doorways, interiors and edges separately with `blocks`. Matching all requested blocks leaves schematic air unchecked. Inspect directional blocks, fluids and mechanisms. The builder omits entity data, text, commands and inventories. For requested inscriptions, inspect sign lines with `mc_read` and use the sign editor separately.
