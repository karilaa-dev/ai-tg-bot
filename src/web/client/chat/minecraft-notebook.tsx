import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Loader } from "@cloudflare/kumo/components/loader";
import { IconBook2, IconDownload, IconMapPin, IconRefresh, IconSearch } from "@tabler/icons-react";
import type { Notebook, SavedLocation } from "../../../minecraft/types.js";
import { localeFor, useUiLanguage, type UiLanguage } from "../i18n.js";
import { RichText } from "../rich-text.js";
import { ChatApiError } from "./api.js";
import { ApiError } from "../api.js";
import { useMinecraftReads } from "./minecraft-reads.js";
import { dimensionName, Location } from "./minecraft-inventory.js";
import "./minecraft-notebook.css";

const en = {
  notebook: "Notebook", locations: "Locations", journal: "Journal", refresh: "Refresh notebook",
  search: "Find a location", download: "Download journal", noMatches: "No matching locations.",
  error: "Couldn’t load this server’s notebook.", noLocations: "No saved locations yet",
  hint: "Ask in chat to save a place, for example “Remember this spot as North dock. Spare boats are under the stairs.”",
  empty: "No journal entries yet", journalHint: "Ask in chat to remember details for next time, like how to operate a farm or what’s left to build.",
};
const strings: Record<UiLanguage, typeof en> = {
  en,
  ru: {
    notebook: "Блокнот", locations: "Места", journal: "Дневник", refresh: "Обновить блокнот",
    search: "Найти место", download: "Скачать дневник", noMatches: "Места не найдены.",
    error: "Не удалось открыть блокнот этого сервера.", noLocations: "Нет сохранённых мест",
    hint: "Попросите в чате сохранить место, например «Запомни это место как Северный причал. Запасные лодки под лестницей».",
    empty: "В дневнике пока нет записей", journalHint: "Попросите в чате записать, как работает ферма или что осталось достроить.",
  },
  uk: {
    notebook: "Нотатник", locations: "Місця", journal: "Щоденник", refresh: "Оновити нотатник",
    search: "Знайти місце", download: "Завантажити щоденник", noMatches: "Місць не знайдено.",
    error: "Не вдалося відкрити нотатник цього сервера.", noLocations: "Немає збережених місць",
    hint: "Попросіть у чаті зберегти місце, наприклад «Запам’ятай це місце як Північний причал. Запасні човни під сходами».",
    empty: "У щоденнику ще немає записів", journalHint: "Попросіть у чаті записати, як працює ферма або що залишилося добудувати.",
  },
};

function Locations({ places }: { places: SavedLocation[] }) {
  const t = strings[useUiLanguage()];
  const [query, setQuery] = useState("");
  if (!places.length) return <div className="mc-empty">
    <IconMapPin size={30} /><strong>{t.noLocations}</strong><p>{t.hint}</p>
  </div>;
  const needle = query.trim().toLowerCase();
  const shown = !needle ? places : places.filter(place =>
    [place.name, place.note, place.dimension, dimensionName(place.dimension), place.position.join(" ")]
      .some(value => value.toLowerCase().includes(needle)));
  return <>
    <label className="mc-note-search"><IconSearch size={17} aria-hidden="true" />
      <input type="search" placeholder={t.search} aria-label={t.search} value={query} onChange={e => setQuery(e.target.value)} />
    </label>
    {!shown.length && <p role="status" className="chat-muted">{t.noMatches}</p>}
    <ul className="mc-locations">
      {shown.map(place => <li key={place.id}>
        <div><strong dir="auto">{place.name}</strong><Location last={place} /></div>
        {place.note && <p>{place.note}</p>}
      </li>)}
    </ul>
  </>;
}

function Journal({ journal }: { journal: Notebook["journal"] }) {
  const lang = useUiLanguage();
  const t = strings[lang];
  if (!journal.text.trim()) return <div className="mc-empty">
    <IconBook2 size={30} /><strong>{t.empty}</strong><p>{t.journalHint}</p>
  </div>;
  function download() {
    const file = new Blob([journal.text], { type: "text/markdown;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = "minecraft-journal.md";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  }
  const date = journal.at ? new Date(journal.at) : undefined;
  return <>
    <div className="mc-journal-actions">
      {date && <time dateTime={date.toISOString()}>{date.toLocaleString(localeFor(lang), { dateStyle: "medium", timeStyle: "short" })}</time>}
      <Button type="button" size="sm" variant="secondary" onClick={download}><IconDownload size={16} />{t.download}</Button>
    </div>
    <article className="chat-prose"><RichText text={journal.text} /></article>
  </>;
}

export function MinecraftNotebook({ revision }: { revision?: number }) {
  const t = strings[useUiLanguage()];
  const [view, setView] = useState<"locations" | "journal">("locations");
  const api = useMinecraftReads();
  const [book, setBook] = useState<Notebook>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    void api.json<Notebook>(api.endpoint + "/notebook", { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setBook(data); })
      .catch(error => {
        if (controller.signal.aborted) return;
        if ((error instanceof ChatApiError || error instanceof ApiError) && [401, 403, 409].includes(error.status)) setBook(undefined);
        setError(true);
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, revision, refresh]);

  return <div className="chat-scroller"><div className="chat-viewport">
    <section className="chat-transcript mc-notebook" aria-label={t.notebook} aria-busy={loading}>
      <div className="mc-note-controls">
        <div role="group" aria-label={t.notebook}>
          <button type="button" aria-label={t.locations} aria-pressed={view === "locations"} onClick={() => setView("locations")}>
            <IconMapPin size={16} />{t.locations}{!!book?.locations.length && <small>{book.locations.length}</small>}
          </button>
          <button type="button" aria-pressed={view === "journal"} onClick={() => setView("journal")}><IconBook2 size={16} />{t.journal}</button>
        </div>
        <Button type="button" size="sm" variant="ghost" aria-label={t.refresh} title={t.refresh} disabled={loading} onClick={() => setRefresh(value => value + 1)}>
          {loading ? <Loader size={16} /> : <IconRefresh size={17} />}
        </Button>
      </div>
      {error && <p role="alert">{t.error}</p>}
      {book && (view === "locations" ? <Locations places={book.locations} /> : <Journal journal={book.journal} />)}
    </section>
  </div></div>;
}
