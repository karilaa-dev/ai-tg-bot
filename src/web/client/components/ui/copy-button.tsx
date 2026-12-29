import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconAlertCircle, IconCheck, IconCopy } from "@tabler/icons-react";
import { sharedStrings, useUiLanguage, type UiLanguage } from "../../i18n.js";
import { copyText } from "../../lib/clipboard.js";

const appearance = {
  message: { size: "sm", className: "chat-action-button" },
  code: { size: "base", className: "button" },
  icon: { size: "base", className: "button button-icon-sm", shape: "square" },
} as const;

interface CopyButtonProps {
  text: string;
  variant: "message" | "code" | "icon";
  locale?: UiLanguage;
  label?: string;
}

/** Keep transient clipboard feedback local so a click doesn't re-highlight the code. */
export function CopyButton({ text, variant, locale, label: customLabel }: CopyButtonProps) {
  const language = useUiLanguage();
  const t = sharedStrings(locale ?? language);
  const [result, setResult] = useState<{ text: string; copied: boolean }>();
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 1800);
    return () => clearTimeout(timer);
  }, [result]);

  const message = variant === "message";
  const iconOnly = variant === "icon";
  const copied = result?.text === text ? result.copied : undefined;
  const feedback = copied === undefined ? null : copied ? t.copied : t.copyFailed;
  const label = feedback ?? customLabel ?? (message ? t.copy : t.copyCode);
  const Icon = copied === undefined ? IconCopy : copied ? IconCheck : IconAlertCircle;
  return <Button variant="ghost" {...appearance[variant]}
    aria-label={label} title={label} onClick={async () => setResult({ text, copied: await copyText(text) })}>
    <Icon size={16} aria-hidden="true" />
    <span className={iconOnly ? "sr-only" : undefined} aria-live="polite">{label}</span>
  </Button>;
}
