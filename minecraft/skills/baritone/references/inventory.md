# Inventory, storage and handoffs

Inspect `inventory` and `screen`. Slots 0–8 correspond to hotbar positions 1–9 for `select`. Slots 9–35 are main inventory, 100+ the crafting grid, 200 the result and 300+ storage. Use the returned IDs. Check components such as map IDs, enchantments and wear.

Open storage in reach and end a script with `interact X Y Z`, `wait 5` and `screen`. Pass the returned `inspection` once to the very next command batch containing transfers (in Python use `play(commands, inspection=view["inspection"])`). Deposits from player slots need it too. An intervening gameplay call invalidates the inspection. Reinspect if the menu changes.

Use `click-slot SLOT [right] [shift]`. Omit `right` for a left click. Begin with consecutive clicks before other commands. For many slots, generate the consecutive clicks in Python. When these two slots hold the requested stacks and there is room, substitute your task, generation and fresh inspection in this example.

```json
{
  "task": "restock",
  "generation": 2,
  "inspection": "3fa50132-1052-44a3-b2a6-0a5548240174",
  "script": "click-slot 300 shift\nclick-slot 301 shift\nwait 5\nscreen"
}
```

Move all requested stacks that fit in one trip. For a full batch wait 20 ticks. Check both inventories, partial merges, free slots and the carried stack. For an exact quantity pick up the source, right-click once per item into the destination and return the remainder. Finish with `close` before moving or crafting.

For the 2×2 grid use `open-inventory` and for a crafting table use `interact X Y Z`. Read `screen`. Crafting needs no storage inspection. Verify the grid and result before taking it.

For a handoff verify the exact stack first. Face the recipient, select the hotbar position, wait a few ticks and use `drop` for one or `drop all` for the whole held stack. Check inventory and nearby item entities. Leave the handoff for its recipient. A drop alone cannot prove receipt.
