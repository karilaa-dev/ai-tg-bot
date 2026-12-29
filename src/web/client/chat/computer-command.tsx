import { CopyButton } from "../components/ui/copy-button.js";

export const linuxCommands = {
  install: "curl -fsSL https://raw.githubusercontent.com/karilaa-dev/ai-karilaa-client/main/install.sh | bash",
  update: "~/.local/lib/ai-karilaa/update.sh",
  access: "~/.local/lib/ai-karilaa/access.sh",
};

export function SetupCode({ text }: { text: string }) {
  return <div className="computer-code"><code dir="ltr">{text}</code><CopyButton text={text} variant="icon" /></div>;
}
