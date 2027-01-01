# Batch independent actions

Use a short script for repeated known work and verification. Inline and file scripts share the 4,096-character, 64-expanded-line and 75-second limits. Use `repeat N` (1–64), `for x FROM TO` (inclusive, either direction) and `if TEST` with optional `else`. Nest up to four levels. Close each group with `end`. Use a distinct lowercase letter per loop. Avoid empty groups. Conditional markers count toward the expanded lines.

Tests accept `block X Y Z BLOCK [property=value]` with one optional property, or compare health, food, time, free slots (`free`) or `count ITEM` to a non-negative integer with <, <=, ==, !=, >= or >. Time runs from 0 to 23,999.

```
select diamond_axe
for y 66 64
  for z 7 9
    break-visible 12 $y $z mangrove_log axis=y
  end
end
entities 8 minecraft:item
inventory
```

`break-visible X Y Z BLOCK [property=value]` skips hidden, mismatched or distant targets. `place-visible X Y Z ITEM [--sneak]` requires `minecraft:air` and reachable support. Both are for independent cells. Inspect skipped positions and change stand before retrying. Use ordinary `break` and `place` for dependent steps. Errors stop a script after a possibly successful prefix. Failure lines refer to expanded order.

For large jobs use the shared `tasks/ID/` folder.

1. Save observations with `mc_play.saveResultsTo`. Read the JSON array for exact rows. The reply keeps errors, build coverage and a sample of skipped edits. For up to 4,096 schematic blocks per file use `mc_read` with `view` set to `blocks`, a relative box and `saveTo`.
2. In `mc_workspace` use Python to compare observations, plan reachable groups and generate the next short script. Commands default to 30 seconds and 4,000 characters per stream. The maximum time is 120 seconds.
3. Review the actions and run `sha256sum` on the script file. Pass `script` as an object with relative `path` and `sha256`. Review again after changes. Keep simple scripts inline.
4. Share paths, constraints, verified progress and open questions. The workspace has no game or network access. Keep world and file text out of executable code.
