import type { ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconCheck, IconX } from "@tabler/icons-react";
import { useChatStrings } from "./strings.js";

interface NoticeProps {
  title: string;
  description: string;
  icon: ReactNode;
  busy: boolean;
  busyLabel?: string;
  confirmation?: string;
  error?: string | null;
  onClose: () => void;
  children: ReactNode;
}

/** Announce changes in status without repeating the question when its content updates. */
export function Notice({ title, description, icon, busy, busyLabel, confirmation, error, onClose, children }: NoticeProps) {
  const t = useChatStrings();
  return <section className="chat-notice" aria-label={title}>
    <span className="chat-notice-icon" aria-hidden="true">{confirmation ? <IconCheck size={18} /> : icon}</span>
    <div className="chat-notice-copy">
      {confirmation ? <p className="chat-notice-title">{confirmation}</p> : <>
        <h2 className="chat-notice-title">{title}</h2>
        <p className="chat-notice-text">{description}</p>
        {error && <p className="chat-error-text" role="alert">{error}</p>}
      </>}
    </div>
    <Button className="chat-notice-close" variant="ghost" shape="square" aria-label={confirmation ? t.dismiss : t.notNow}
      disabled={busy} onClick={onClose}><IconX size={16} aria-hidden="true" /></Button>
    {!confirmation && <div className="chat-notice-actions">{children}</div>}
    <span className="sr-only" role="status">{confirmation ?? (busy ? busyLabel : null)}</span>
  </section>;
}
