import fs from "node:fs/promises";
import { CODEX_SKILLS, modalImageLayers } from "../modal-template/image.js";

const destination = "dist/modal-template/assets";
await fs.rm(destination, { recursive: true, force: true });
await fs.cp("modal-template/assets", destination, { recursive: true });
await fs.copyFile("modal-template/save-sound.py", "dist/modal-template/save-sound.py");
await fs.copyFile("modal-template/workspace.py", "dist/modal-template/workspace.py");

await fs.copyFile("modal-template/codex.toml", "dist/modal-template/codex.toml");
await fs.copyFile("modal-template/requirements.toml", "dist/modal-template/requirements.toml");
// Ship the same reviewed skill directories as the sandbox image.
for (const name of CODEX_SKILLS) await fs.cp(`skills/${name}`, `dist/skills/${name}`, { recursive: true });

// The no-shell Minecraft agents load this through mc_skill on the worker.
await fs.cp("minecraft/skills/baritone", "dist/minecraft/skills/baritone", { recursive: true });

// Validate the packaged files using the compiled image recipe's own asset list.
await modalImageLayers();
