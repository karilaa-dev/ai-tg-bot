import { IconBrandApple, IconBrandLinux, IconBrandWindows, IconCpu, IconDeviceDesktop, IconDeviceLaptop, IconDevicesPc, IconServer } from "@tabler/icons-react";
import type { ClientDevice, DeviceIcon } from "../../device-types.js";

const icons = {
  laptop: IconDeviceLaptop,
  desktop: IconDeviceDesktop,
  server: IconServer,
  mini: IconCpu,
  workstation: IconDevicesPc,
} satisfies Record<DeviceIcon, typeof IconDeviceDesktop>;

const logos = { macos: IconBrandApple, linux: IconBrandLinux, windows: IconBrandWindows };

export function ComputerIcon({ device, size }: {
  device: Pick<ClientDevice, "platform" | "icon">; size: number;
}) {
  const Icon = device.icon ? icons[device.icon] : logos[device.platform];
  return <Icon size={size} aria-hidden="true" />;
}
