import type { ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { useSharedStrings } from "../../i18n.js";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirm: string;
  icon: ReactNode;
  destructive?: boolean;
  busy: boolean;
  error?: string;
  children?: ReactNode;
  onClose: () => void;
  onConfirm: () => void;
}

/** Keep the dialog mounted for focus restoration and prevent a second action while saving. */
export function ConfirmDialog({ open, title, description, confirm, icon, destructive, busy, error, children, onClose, onConfirm }: ConfirmDialogProps) {
  const t = useSharedStrings();
  return <Dialog.Root open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <Dialog size="lg" className="chat-dialog">
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description>{description}</Dialog.Description>
      {children}
      {error && <p className="chat-error-text" role="alert">{error}</p>}
      <div className="chat-dialog-actions">
        <Dialog.Close render={<Button variant="secondary" disabled={busy}>{t.cancel}</Button>} />
        <Button variant={destructive ? "destructive" : "primary"} icon={icon} disabled={busy} loading={busy} onClick={onConfirm}>{confirm}</Button>
      </div>
    </Dialog>
  </Dialog.Root>;
}
