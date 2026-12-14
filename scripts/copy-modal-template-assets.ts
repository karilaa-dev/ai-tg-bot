import fs from "node:fs/promises";
import { modalImageLayers } from "../modal-template/image.js";

const destination = "dist/modal-template/assets";
await fs.rm(destination, { recursive: true, force: true });
await fs.cp("modal-template/assets", destination, { recursive: true });
await fs.copyFile("modal-template/workspace.py", "dist/modal-template/workspace.py");

// Validate the packaged files using the compiled image recipe's own asset list.
await modalImageLayers();
