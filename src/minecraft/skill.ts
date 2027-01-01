import { readFile } from "node:fs/promises";
import { z } from "zod";

// The Minecraft Codex processes have no local environment. Read just the
// reviewed page through a dynamic tool, never a path supplied by an agent.
const pages = {
  baritone: "SKILL.md",
  travel: "references/travel.md",
  gathering: "references/gathering.md",
  building: "references/building.md",
  automation: "references/automation.md",
  inventory: "references/inventory.md",
} as const;
type Topic = keyof typeof pages;
export const skillSchema = z.strictObject({ topic: z.enum(Object.keys(pages) as [Topic, ...Topic[]]) });

export async function readSkill(input: z.infer<typeof skillSchema>) {
  const { topic } = skillSchema.parse(input);
  const url = new URL("../../minecraft/skills/baritone/" + pages[topic], import.meta.url);
  return { topic, text: await readFile(url, "utf8") };
}
