import { useEffect, useState } from "react";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { IconBrandTelegram, IconLayoutDashboard, IconLogout, IconMoon, IconSelector, IconSettings, IconSun } from "@tabler/icons-react";
import { useUiLanguage } from "../i18n.js";
import { useTheme } from "../use-theme.js";
import { chatApi, describeError } from "./api.js";
import type { SignedIn } from "./gate.js";
import { useChatStrings, type ChatStrings } from "./strings.js";

const displayName = (session: SignedIn, t: ChatStrings) => session.user.name || (session.user.username ? `@${session.user.username}` : t.user(session.user.id));

/** The account's Telegram photo as a blob URL, or null while it loads or when there is none. */
function useAvatar(userId: number) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let created: string | null = null;
    void chatApi.avatar(controller.signal).then(async response => {
      if (response.status !== 200) return;
      const blob = await response.blob();
      if (controller.signal.aborted || !blob.type.startsWith("image/")) return;
      created = URL.createObjectURL(blob);
      setUrl(created);
    }).catch(() => { /* The initial stays in place. */ });
    return () => { controller.abort(); if (created) URL.revokeObjectURL(created); setUrl(null); };
  }, [userId]);
  return url;
}

export function AccountMenu({ session, signOut, onSettings }: {
  session: SignedIn;
  signOut: () => Promise<void>;
  onSettings: () => void;
}) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const [signOutError, setSignOutError] = useState<unknown>(null);
  const leave = async () => {
    setSignOutError(null);
    try { await signOut(); } catch (error) { setSignOutError(error ?? new Error()); }
  };
  const name = displayName(session, t);
  const theme = useTheme();
  const avatar = useAvatar(session.user.id);
  const [avatarFailed, setAvatarFailed] = useState<string | null>(null);
  const identity = <>
    <span className="chat-avatar" aria-hidden="true">{avatar && avatar !== avatarFailed
      ? <img src={avatar} alt="" decoding="async" onError={() => setAvatarFailed(avatar)} />
      : name.replace("@", "").split(/\s+/).slice(0, 2).map(part => part.charAt(0)).join("").toUpperCase()}</span>
    <span className="chat-account-copy"><span className="chat-account-name">{name}</span>
      <span className="chat-muted">{session.user.username && session.user.name ? `@${session.user.username}` : t.telegramAccount}</span></span>
  </>;

  return <>
    {signOutError !== null && <p className="chat-error-text" role="alert">{describeError(signOutError, t.signOutFailed, language)}</p>}
    <DropdownMenu>
      <DropdownMenu.Trigger render={<button type="button" className="chat-account" aria-label={t.account(name)}>
        {identity}
        <IconSelector size={14} aria-hidden="true" />
      </button>} />
      <DropdownMenu.Content side="top" align="start" sideOffset={6} className="chat-account-menu">
        <div className="chat-account-summary">{identity}</div>
        <DropdownMenu.RadioGroup className="chat-themes" value={theme.dark ? "dark" : "light"}
          onValueChange={value => { if ((value === "dark") !== theme.dark) theme.toggle(); }}>
          <DropdownMenu.RadioItem disabled={theme.dark && !theme.canToggle} value="light" closeOnClick={false}><IconSun size={16} aria-hidden="true" />{t.light}</DropdownMenu.RadioItem>
          <DropdownMenu.RadioItem disabled={!theme.dark && !theme.canToggle} value="dark" closeOnClick={false}><IconMoon size={16} aria-hidden="true" />{t.dark}</DropdownMenu.RadioItem>
        </DropdownMenu.RadioGroup>
        {session.botUsername && <DropdownMenu.LinkItem icon={<IconBrandTelegram size={16} aria-hidden="true" />} href={`https://t.me/${encodeURIComponent(session.botUsername)}`} target="_blank" rel="noopener noreferrer">{t.openBot(session.botUsername)}</DropdownMenu.LinkItem>}
        {session.admin && !window.matchMedia("(display-mode: standalone)").matches && <DropdownMenu.LinkItem icon={<IconLayoutDashboard size={16} aria-hidden="true" />} href="/admin">{t.adminPanel}</DropdownMenu.LinkItem>}
        <DropdownMenu.Item icon={<IconSettings size={16} aria-hidden="true" />} onClick={onSettings}>{t.settings}</DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={<IconLogout size={16} aria-hidden="true" />} onClick={() => void leave()}>{t.signOut}</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  </>;
}
