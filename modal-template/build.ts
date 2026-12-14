import { ModalClient } from "modal";
import { buildModalImage, modalImageLayers, MODAL_BASE } from "./image.js";

if (process.argv.includes("--dockerfile")) {
  console.log([`FROM ${MODAL_BASE}`, ...(await modalImageLayers()).flat()].join("\n"));
} else {
  if (!process.env.MODAL_TOKEN_ID || !process.env.MODAL_TOKEN_SECRET) {
    throw new Error("Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET to build a Modal image.");
  }
  const client = new ModalClient();
  try {
    const id = await buildModalImage(client, process.env.MODAL_APP_NAME ?? "ai-tg-bot");
    console.log(`MODAL_IMAGE_ID=${id}`);
  } finally {
    client.close();
  }
}
