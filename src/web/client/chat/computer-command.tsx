import { CopyButton } from "../components/ui/copy-button.js";

export const linuxCommands = {
  install: "curl -fsSL https://raw.githubusercontent.com/karilaa-dev/ai-karilaa-client/main/install.sh | bash",
  access: "ai-karilaa access",
};

export function SetupCode({ text }: { text: string }) {
  return <div className="computer-code"><code dir="ltr">{text}</code><CopyButton text={text} variant="icon" /></div>;
}
