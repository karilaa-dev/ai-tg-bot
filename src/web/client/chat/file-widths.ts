import { createContext, useEffect, useState } from "react";
import { z } from "zod";

const key = "chat-file-widths";
export const defaultWidths = { assistant: 60, user: 40 };
export const minimumWidths = { assistant: 45, user: 36 };
const schema = z.object({
  assistant: z.number().int().min(minimumWidths.assistant).max(100),
  user: z.number().int().min(minimumWidths.user).max(100),
});
type FileWidths = z.infer<typeof schema>;

function readWidths(): FileWidths {
  try {
    const result = schema.safeParse(JSON.parse(localStorage.getItem(key) ?? "null"));
    if (result.success) return result.data;
  } catch { /* Storage can be disabled or contain invalid JSON. */ }
  return defaultWidths;
}

export const FileWidthContext = createContext<{ widths: FileWidths; save: (next: FileWidths) => void } | null>(null);

export function useFileWidths() {
  const [widths, setWidths] = useState(readWidths);
  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key === key || event.key === null) setWidths(readWidths());
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, []);
  const save = (next: FileWidths) => {
    setWidths(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep the choice for this page. */ }
  };
  return { widths, save };
}
