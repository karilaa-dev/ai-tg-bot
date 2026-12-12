import type { ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { useSidebar } from "@cloudflare/kumo/components/sidebar";
import { IconLayoutSidebar, IconMenu2 } from "@tabler/icons-react";
import { useChatStrings } from "./strings.js";

/** The sidebar is a sheet on narrow screens, so each view header carries its opener. */
export function MobileNavButton() {
  const t = useChatStrings();
  const { isMobile, openMobile, setOpenMobile, open, toggleSidebar } = useSidebar();
  if (!isMobile) return open ? null : <Button variant="ghost" shape="square" aria-label={t.openChats} aria-expanded={false} onClick={toggleSidebar}><IconLayoutSidebar size={18} aria-hidden="true" /></Button>;
  return <Button variant="ghost" shape="square" aria-label={t.openChats} aria-expanded={openMobile} className="chat-nav-button" onClick={() => setOpenMobile(true)}><IconMenu2 size={20} aria-hidden="true" /></Button>;
}

/** Pages keep a slim bar for navigation and status; their title opens the content column. */
export function PageHeader({ actions }: { actions?: ReactNode }) {
  return <header className="chat-view-header">
    <MobileNavButton />
    <span className="chat-view-spacer" />
    {actions && <div className="chat-view-actions">{actions}</div>}
  </header>;
}

export function PageTitle({ title, description }: { title: string; description?: string }) {
  return <div className="chat-page-title"><h1>{title}</h1>{description && <p className="chat-muted">{description}</p>}</div>;
}
