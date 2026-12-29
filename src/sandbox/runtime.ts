import type { DeviceHub } from "../devices/hub.js";
import { RoutedRuntime } from "../devices/runtime.js";
import { ModalRuntime } from "../modal/runtime.js";
import type { RuntimeInput } from "./files.js";
import type { CommandRuntime } from "./types.js";

export async function createCommandRuntime(input: RuntimeInput, devices?: DeviceHub): Promise<CommandRuntime> {
  const { config, repos } = input;
  await repos.modalWorkspaces.assertReady(config.SANDBOX_DEPLOYMENT_ID, config.MODAL_APP_NAME);
  const modal = new ModalRuntime(input);
  return devices ? new RoutedRuntime(input, modal, devices) : modal;
}
