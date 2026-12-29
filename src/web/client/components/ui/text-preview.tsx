import { useState } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { IconDownload, IconTextWrap, IconX } from "@tabler/icons-react";
import { downloadFromComputer } from "../../attachments.js";
import { useSharedStrings } from "../../i18n.js";
import { Button, buttonVariants } from "./button.js";
import { CopyButton } from "./copy-button.js";

export function TextPreview({ name, url, text, save, truncated, open, onOpenChange }: {
  name: string; url: string; text: string; save?: (name: string) => void; truncated?: boolean; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const t = useSharedStrings();
  const [wrap, setWrap] = useState(false);
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog className="chat-dialog text-preview">
      <header>
        <div>
          <Dialog.Title title={name}>{name}</Dialog.Title>
          <Dialog.Description>{t.textPreview}{truncated && t.firstKilobytes}</Dialog.Description>
        </div>
        <Button variant="ghost" size="icon-sm" aria-pressed={wrap} aria-label={t.wrapLines} title={t.wrapLines} onClick={() => setWrap(!wrap)}>
          <IconTextWrap aria-hidden="true" />
        </Button>
        <CopyButton text={text} variant="icon" label={t.copy} />
        <a className={buttonVariants({ variant: "ghost", size: "icon-sm" })} href={url} download={name} onClick={downloadFromComputer(save)} aria-label={t.downloadFile(name)} title={t.download}>
          <IconDownload aria-hidden="true" />
        </a>
        <Dialog.Close render={<Button variant="ghost" size="icon-sm" aria-label={t.closePreview} title={t.closePreview}><IconX aria-hidden="true" /></Button>} />
      </header>
      <pre tabIndex={0} data-wrap={wrap} aria-label={t.textPreview}>{text || t.emptyFile}</pre>
    </Dialog>
  </Dialog.Root>;
}
