# Travel and player observations

Match the linked UUID from `mc_status` to a fresh `entities 64 minecraft:player`. Filter by type because lists stop at 40. Use the exact Java name. For a moving player run one continuous interval.

```
baritone follow player Builder --for 55
entities 64 minecraft:player
state
```

Renew promptly for sustained following. For a rendezvous stop when close. If tracking stops, check range, dimension, name and obstacles. Avoid repeated walks to stale coordinates.

Each scan keeps its own `pos` and distance. The `latestView` object is sampled after the script. For “in front of me” use `latestView.front`, a feet-level cell clear of the player's body. Check occupancy, support and reach. Its `facing`, `yaw` and `pitch` describe the view. For “where I am looking” use `latestView.aim`, an estimated block hit up to five blocks away. Add the face vector to the hit position for an adjacent placement. A null hit needs another observation. Recheck if the player moved.

## Walking

Dismount first. Keep targets within 20,000 blocks per axis. Normal travel cannot dig or bridge. Use `goto X Y Z [--near R] [--timeout S]` for arrival before a dependent action. R is 0–9 and S is 1–60. Failure stops the script. Feet on paths or farmland may register at floor(player Y + 0.125). Use `horizon goto X Y Z --direct --timeout 8` only for a clear, safe path.

For partial progress use `baritone goto X Z --for 40` followed by `state`. The timed form also accepts Y alone, X Y Z or a block ID. Other timed goals are `thisway DISTANCE` along the current facing, `surface`, `axis` and `explore [X Z]`. Check position after each.

## Flight and boats

For `elytra X Y Z --timeout 60` equip usable wings and at least six plain rockets. Start at an open high ledge with a clear drop of eight or more blocks. Choose open landings within the 60-second leg limit. Success requires landing within 16 blocks horizontally and four vertically. Walk the final stretch after landing.

A timed-out flight can leave you airborne. Check `state` immediately. If `player.fall_flying` is true and supplies allow, resume with `elytra` toward a safe landing. Confirm `player.on_ground` before walking.

`boats` lists up to 16 boats within 32 blocks. Approach an empty one in reach and sight, unmounted and standing. Use `boat ID X Z [X Z ...] --timeout 50` for 1–8 open-water waypoints. Horizon boards, steers and dismounts. After about six seconds without progress, check for `stuck`, rescan and change route. Verify player and boat positions.
