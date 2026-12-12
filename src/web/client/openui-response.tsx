import { Component, createContext, useContext, useId, useMemo, useState, type ReactNode } from "react";
import { IconArrowRight, IconChevronDown, IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Button, LayerCard, Table, Text } from "@cloudflare/kumo";
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { UiBarChart, UiButton, UiCard, UiGrid, UiImage, UiMetric, UiStack, UiSteps, UiTable, UiText } from "../../openui/library.js";
import { safeOpenUi } from "../../openui/validate.js";
import { AuthenticatedImage, ImageProvider, type OpenUiImageSource } from "./authenticated-image.js";
import { LanguageContext, type OpenUiLanguage } from "./openui-language.js";
import { visualComponents } from "./openui-visuals.js";

const ActionContext = createContext<((text: string) => void) | undefined>(undefined);
const TextComponent = defineComponent({ ...UiText, component: ({ props }) => <Text as="p">{props.content}</Text> });
// Render suggestions once, at the end of the reply. Older replies may offer several actions.
const ButtonComponent = defineComponent({ ...UiButton, component: () => null });
type Suggestion = ReturnType<typeof UiButton.props.parse>;
function suggestions(nodes: Array<{ typeName: string; props: Record<string, unknown> }>): Suggestion[] {
  return nodes.flatMap(node => {
    if (node.typeName === "Button") return [UiButton.props.parse(node.props)];
    if (Array.isArray(node.props.children)) return suggestions(node.props.children);
    return [];
  });
}

function FollowUp({ actions }: { actions: Suggestion[] }) {
  const onAction = useContext(ActionContext);
  const language = useContext(LanguageContext);
  const [first, ...more] = actions;
  if (!first) return null;
  return <div className="reply-actions">
    <Button type="button" variant="ghost" className="reply-follow-up" disabled={!onAction} onClick={() => onAction?.(first.message)}>
      {first.label}<IconArrowRight size={16} aria-hidden="true" />
    </Button>
    {more.length > 0 && <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" disabled={!onAction}
        aria-label={language === "ru" ? "Другие варианты" : "More suggestions"}><IconChevronDown size={16} aria-hidden="true" /></Button>} />
      <DropdownMenu.Content align="end">
        {more.map((action, i) => <DropdownMenu.Item key={i} onClick={() => onAction?.(action.message)}>{action.label}</DropdownMenu.Item>)}
      </DropdownMenu.Content>
    </DropdownMenu>}
  </div>;
}
const TableComponent = defineComponent({ ...UiTable, component: ({ props }) => (
  <div className="reply-table max-w-full overflow-x-auto">
    <Table>
      <caption className="mb-2 text-left text-sm font-medium">{props.caption}</caption>
      <Table.Header><Table.Row>{props.columns.map((column, index) => <Table.Head key={index}>{column}</Table.Head>)}</Table.Row></Table.Header>
      <Table.Body>{props.rows.map((row, index) => <Table.Row key={index}>{row.map((cell, cellIndex) => <Table.Cell key={cellIndex}>{cell}</Table.Cell>)}</Table.Row>)}</Table.Body>
    </Table>
  </div>
) });
const ImageComponent = defineComponent({ ...UiImage, component: function Picture({ props }) {
  return <AuthenticatedImage {...props} language={useContext(LanguageContext)} />;
} });
const MetricComponent = defineComponent({ ...UiMetric, component: ({ props }) => (
  <dl className="m-0 grid min-w-0 content-start gap-1.5 rounded-lg bg-kumo-tint px-4 py-3">
    <dt className="text-sm text-kumo-subtle">{props.label}</dt>
    <dd className="m-0 break-words text-2xl font-semibold tabular-nums">{props.value}</dd>
    {props.detail && <dd className="m-0 text-sm text-kumo-subtle">{props.detail}</dd>}
  </dl>
) });
const BarChartComponent = defineComponent({ ...UiBarChart, component: ({ props }) => {
  const values = props.values.map(Number);
  const max = Math.max(...values);
  return <figure className="reply-chart m-0 grid min-w-0 gap-3">
    <figcaption className="text-sm font-medium">{props.title}</figcaption>
    <ul className="m-0 grid list-none gap-3 p-0">{props.labels.map((label, index) => <li key={index}>
      <span>{label}</span>
      <div aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-kumo-tint"><div className="h-full rounded-full bg-kumo-brand" style={{ width: `${max > 0 ? values[index] / max * 100 : 0}%` }} /></div>
      <span className="font-medium tabular-nums">{props.values[index]}{props.unit ? ` ${props.unit}` : ""}</span>
    </li>)}</ul>
  </figure>;
} });
const StepsComponent = defineComponent({ ...UiSteps, component: ({ props }) => (
  <section className="grid min-w-0 gap-3" aria-label={props.title}>
    <Text as="h4" bold>{props.title}</Text>
    <ol className="reply-steps m-0 grid list-none gap-4 p-0">{props.titles.map((title, index) => <li key={index} className="flex min-w-0 items-start gap-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-kumo-tint text-sm font-medium tabular-nums" aria-hidden="true">{index + 1}</span>
      <div className="grid min-w-0 gap-1"><Text bold>{title}</Text>{props.descriptions[index] && <Text as="p" variant="secondary">{props.descriptions[index]}</Text>}</div>
    </li>)}</ol>
  </section>
) });
const CardComponent = defineComponent({ ...UiCard, component: ({ props, renderNode }) => (
  <LayerCard className="min-w-0 px-5 py-4">
    <div className="grid gap-3"><Text as="h3" variant="heading">{props.title}</Text>{renderNode(props.children)}</div>
  </LayerCard>
) });
const StackComponent = defineComponent({ ...UiStack, component: ({ props, renderNode }) => <div className="grid min-w-0 gap-4">
  {renderNode(props.children)}
  <FollowUp actions={suggestions(props.children)} />
</div> });
/** Overlap the slides so all their private file references stay registered while the gallery is mounted. */
function Panorama({ pictures }: { pictures: Array<ReturnType<typeof UiImage.props.parse>> }) {
  const language = useContext(LanguageContext);
  const [selected, setSelected] = useState(0);
  const id = useId();
  const move = (delta: number) => setSelected(index => (index + delta + pictures.length) % pictures.length);
  return <div className="reply-panorama">
    <div className="reply-slides">
      {pictures.map((picture, i) => <div key={i} role="tabpanel" id={`${id}-slide-${i}`} aria-labelledby={`${id}-tab-${i}`} inert={i !== selected}>
        <AuthenticatedImage {...picture} caption="" language={language} />
      </div>)}
      <button type="button" aria-label={language === "ru" ? "Предыдущее фото" : "Previous photo"} onClick={() => move(-1)}><IconChevronLeft size={18} /></button>
      <button type="button" aria-label={language === "ru" ? "Следующее фото" : "Next photo"} onClick={() => move(1)}><IconChevronRight size={18} /></button>
    </div>
    <div role="tablist" aria-label={language === "ru" ? "Фотографии" : "Photos"}>
      {pictures.map(({ alt }, i) => {
        const day = /^(.*?\d+)\s+·\s+(.+)$/u.exec(alt);
        return <button key={i} type="button" role="tab" aria-selected={selected === i}
        id={`${id}-tab-${i}`} aria-controls={`${id}-slide-${i}`} tabIndex={selected === i ? 0 : -1}
        onClick={() => setSelected(i)} onKeyDown={event => {
          const count = pictures.length;
          const next = { ArrowRight: (i + 1) % count, ArrowLeft: (i + count - 1) % count, Home: 0, End: count - 1 }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          setSelected(next);
          document.getElementById(`${id}-tab-${next}`)?.focus();
        }} title={alt}><small>{day?.[1] ?? `${i + 1} / ${pictures.length}`}</small><span>{day?.[2] ?? alt}</span></button>;
      })}
    </div>
    <p aria-live="polite">{pictures[selected]?.caption || pictures[selected]?.alt}</p>
  </div>;
}

const GridComponent = defineComponent({ ...UiGrid, component: ({ props, renderNode }) => {
  if (props.children.length > 1 && props.children.every(child => child.typeName === "Image")) {
    return <Panorama pictures={props.children.map(child => UiImage.props.parse(child.props))} />;
  }
  return <div className="grid min-w-0 gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 15rem), 1fr))" }}>{renderNode(props.children)}</div>;
} });

const library = createLibrary({ components: [StackComponent, CardComponent, TextComponent, TableComponent, ButtonComponent, ImageComponent, MetricComponent, BarChartComponent, StepsComponent, GridComponent, ...visualComponents], root: "Stack" });

interface GenerativeResponseProps { source: string; onAction?: (text: string) => void; imageSource?: OpenUiImageSource; language?: OpenUiLanguage; onImagesRendered?: (ids: ReadonlySet<string>) => void }

/** The message's accessible text fallback lives outside this optional renderer. */
export function GenerativeResponse({ source, onAction, imageSource, language = "en", onImagesRendered }: GenerativeResponseProps) {
  const validated = useMemo(() => safeOpenUi(source), [source]);
  if (!validated) return null;
  return <RenderBoundary key={`${imageSource?.threadId ?? ""}:${validated}`}><LanguageContext.Provider value={language}>
    <ImageProvider imageSource={imageSource} onImagesRendered={onImagesRendered}><ValidatedResponse source={validated} onAction={onAction} /></ImageProvider>
  </LanguageContext.Provider></RenderBoundary>;
}

function ValidatedResponse({ source, onAction }: { source: string; onAction?: (text: string) => void }) {
  const [failed, setFailed] = useState(false);
  const language = useContext(LanguageContext);
  if (failed) return null;
  return <ActionContext.Provider value={onAction}>
    <div className="reply-visual my-3 min-w-0 break-words text-sm" aria-label={language === "ru" ? "Интерактивный ответ" : "Interactive response"}>
      <Renderer response={source} library={library} isStreaming={false} toolProvider={null} publishObservability={false}
        onError={errors => { if (errors.length) setFailed(true); }} />
    </div>
  </ActionContext.Provider>;
}

class RenderBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}
