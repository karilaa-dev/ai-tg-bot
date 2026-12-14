import { ModalRuntime } from "../modal/runtime.js";
import type { RuntimeInput } from "./files.js";
import type { CommandRuntime } from "./types.js";

export async function createCommandRuntime(input: RuntimeInput): Promise<CommandRuntime> {
  const { config, repos } = input;
  await repos.modalWorkspaces.assertReady(config.SANDBOX_DEPLOYMENT_ID, config.MODAL_APP_NAME);
  return new ModalRuntime(input);
}
