import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { TooltipProvider } from "@cloudflare/kumo/components/tooltip";
import { BrandMark } from "../brand.js";
import { Sidebar, useSidebar } from "@cloudflare/kumo/components/sidebar";
import { IconLayoutSidebar, IconMenu2 } from "@tabler/icons-react";
import { FileWidthContext, useFileWidths } from "./file-widths.js";
import { useChatStrings } from "./strings.js";

declare module "react" {
  interface CSSProperties { "--sidebar-width"?: string; "--assistant-file-width"?: string; "--user-file-width"?: string }
}
// Room for a title and a time; Kumo's 16.25rem default is narrower on this app's 14px root.
const sidebarStyle = { "--sidebar-width": "258px" } satisfies CSSProperties;

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const files = useFileWidths();
  const style = { ...sidebarStyle, "--assistant-file-width": `${files.widths.assistant}%`, "--user-file-width": `${files.widths.user}%` };
  return <TooltipProvider>
    <FileWidthContext.Provider value={files}>
      <Sidebar.Provider collapsible="offcanvas" className="chat-shell" style={style}>{children}</Sidebar.Provider>
    </FileWidthContext.Provider>
  </TooltipProvider>;
}

export function WorkspaceSidebarHeader({ href, onHome, collapseLabel }: { href: string; onHome: () => void; collapseLabel?: string }) {
  const t = useChatStrings();
  const { isMobile, toggleSidebar } = useSidebar();
  return <Sidebar.Header className="chat-sidebar-head">
    <a className="chat-brand" href={href} onClick={event => { event.preventDefault(); onHome(); }}><BrandMark /><span>{t.appName}</span></a>
    {isMobile ? <Sidebar.Close aria-label={collapseLabel ? "Close navigation" : t.closeChats} />
      : <Button variant="ghost" shape="square" aria-label={collapseLabel ?? t.closeChats} aria-expanded onClick={toggleSidebar}><IconLayoutSidebar size={17} aria-hidden="true" /></Button>}
  </Sidebar.Header>;
}

/** The sidebar is a sheet on narrow screens, so each view header carries its opener. */
export function MobileNavButton({ label }: { label?: string }) {
  const t = useChatStrings();
  const { isMobile, openMobile, setOpenMobile, open, toggleSidebar } = useSidebar();
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    // The close button dismisses the sheet without restoring focus to its trigger.
    if (!openMobile && opener.current) {
      opener.current.focus({ preventScroll: true });
      opener.current = null;
    }
  }, [openMobile]);
  if (!isMobile) return open ? null : <Button variant="ghost" shape="square" aria-label={label ?? t.openChats} aria-expanded={false} onClick={toggleSidebar}><IconLayoutSidebar size={18} aria-hidden="true" /></Button>;
  return <Button variant="ghost" shape="square" aria-label={label ?? t.openChats} aria-expanded={openMobile} className="chat-nav-button"
    onClick={event => { opener.current = event.currentTarget; setOpenMobile(true); }}><IconMenu2 size={20} aria-hidden="true" /></Button>;
}

/** Pages keep a slim bar for navigation and status; their title opens the content column. */
export function PageHeader({ actions, leading }: { actions?: ReactNode; leading?: ReactNode }) {
  return <header className="chat-view-header">
    {leading ?? <MobileNavButton />}
    <span className="chat-view-spacer" />
    {actions && <div className="chat-view-actions">{actions}</div>}
  </header>;
}

export function PageTitle({ title, description }: { title: string; description?: string }) {
  return <div className="chat-page-title"><h1>{title}</h1>{description && <p className="chat-muted">{description}</p>}</div>;
}
