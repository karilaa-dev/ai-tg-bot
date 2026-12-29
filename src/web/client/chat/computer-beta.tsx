import { IconFlask } from "@tabler/icons-react";
import { useComputerStrings } from "./computer-strings.js";

export function ComputerBeta() {
  return <span className="computer-beta"><IconFlask size={14} aria-hidden="true" />{useComputerStrings().beta}</span>;
}
