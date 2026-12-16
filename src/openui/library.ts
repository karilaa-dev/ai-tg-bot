import { createLibrary, defineComponent } from "@openuidev/lang-core";
import { z } from "zod/v4";
import { isUuid } from "../utils/uuid.js";

export const OPENUI_MAX_SOURCE_CHARS = 24_000;
export const OpenUiActionText = z.string().trim().min(1).max(2_000);
export const OpenUiImageSource = z.string().refine(value => value.startsWith("file:") && isUuid(value.slice(5)), "Use an existing chat file UUID.");
const label = z.string().trim().min(1).max(200);
const chartValue = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/u);

export const UiText = defineComponent({
  name: "Text", description: "Plain text, rendered literally. Use for explanations and summaries.",
  props: z.object({ content: z.string().min(1).max(8_000) }), component: null,
});
export const UiButton = defineComponent({
  name: "Button", description: "Offer at most one specific follow-up. A click sends the message to chat.",
  props: z.object({ label: z.string().trim().min(1).max(120), message: OpenUiActionText }), component: null,
});
export const UiTable = defineComponent({
  name: "Table", description: "A small accessible data table. Each row must have exactly one plain string per column.",
  props: z.object({
    caption: z.string().trim().min(1).max(200),
    columns: z.array(z.string().trim().min(1).max(120)).min(1).max(8),
    rows: z.array(z.array(z.string().max(1_000)).min(1).max(8)).max(40),
  }), component: null,
});
export const UiImage = defineComponent({
  name: "Image", description: "An existing chat image with descriptive alt text and a caption.",
  props: z.object({ source: OpenUiImageSource, alt: z.string().trim().min(1).max(1_000), caption: z.string().max(1_000) }), component: null,
});
export const UiMetric = defineComponent({
  name: "Metric", description: "A prominent key fact or number with its unit in value and explanatory context in detail. Use real supported values.",
  props: z.object({ label, value: z.string().trim().min(1).max(120), detail: z.string().max(500) }), component: null,
});
export const UiBarChart = defineComponent({
  name: "BarChart", description: "Compare non-negative quantities with horizontal bars starting at zero. Provide matching labels and decimal strings in values, and the shared unit. Use Table for signed values or exact comparisons.",
  props: z.object({ title: label, labels: z.array(label).min(1).max(12), values: z.array(chartValue).min(1).max(12), unit: z.string().max(80) }), component: null,
});
export const UiSteps = defineComponent({
  name: "Steps", description: "A numbered process, itinerary or timeline. Each title has a matching description; include dates/times in titles when useful.",
  props: z.object({ title: label, titles: z.array(label).min(1).max(10), descriptions: z.array(z.string().max(1_000)).min(1).max(10) }), component: null,
});
export const OpenUiTone = z.enum(["default", "issue", "warning", "success"]);
export const OpenUiLinkUrl = z.string().max(2_048).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && url.hostname.includes(".");
}, "Use a complete https:// source URL.");
export const UiFlowStep = defineComponent({
  name: "FlowStep", description: "One cause or event in a Flow. tone is \"default\", \"issue\" (the failure or root cause), \"warning\" (a missed signal or risk) or \"success\" (a fix or safe state).",
  props: z.object({ title: label, detail: z.string().max(600), tone: OpenUiTone }), component: null,
});
export const UiFlow = defineComponent({
  name: "Flow", description: "A connected cause-and-effect chain showing how one event led to the next. Mark the step where things went wrong with tone \"issue\". Add a short takeaway in note, or \"\".",
  props: z.object({ title: label, steps: z.array(UiFlowStep.ref).min(2).max(8), note: z.string().max(600) }), component: null,
});
export const UiStat = defineComponent({
  name: "Stat", description: "One compact number or short value in a StatGrid, with an optional short label (or \"\") and a tone.",
  props: z.object({ value: z.string().trim().min(1).max(40), label: z.string().max(120), tone: OpenUiTone }), component: null,
});
export const UiStatGrid = defineComponent({
  name: "StatGrid", description: "A compact panel of several related real values, such as measured figures, scores or the exact numbers being discussed. Use note to explain what they show together, or \"\".",
  props: z.object({ title: label, stats: z.array(UiStat.ref).min(2).max(12), note: z.string().max(600) }), component: null,
});
export const UiLink = defineComponent({
  name: "Link", description: "A source or action link that opens a real, verified https:// page in a new tab. Use the page or site name as label.",
  props: z.object({ label: z.string().trim().min(1).max(80), url: OpenUiLinkUrl }), component: null,
});
export const UiItem = defineComponent({
  name: "Item", description: "One recommended option (place, product, book, tool) in an ItemList: name, thumbnail image as file:UUID or \"\", short facts in meta (such as cuisine, price, area), a description of why it is worth considering, and up to 3 Links to its sources or official pages.",
  props: z.object({
    title: label, image: z.union([z.literal(""), OpenUiImageSource]), meta: z.array(z.string().trim().min(1).max(60)).max(4),
    description: z.string().max(800), links: z.array(UiLink.ref).max(3),
  }), component: null,
});
export const UiItemList = defineComponent({
  name: "ItemList", description: "A list of recommendations with optional thumbnails, short facts, descriptions and source links. Use for places to visit, products or other options the user can choose between.",
  props: z.object({ title: label, items: z.array(UiItem.ref).min(1).max(8) }), component: null,
});
const content = z.union([UiText.ref, UiTable.ref, UiButton.ref, UiImage.ref, UiMetric.ref, UiBarChart.ref, UiSteps.ref, UiFlow.ref, UiStatGrid.ref, UiItemList.ref]);
export const UiCard = defineComponent({
  name: "Card", description: "A titled card grouping related text, pictures, metrics, charts, steps or follow-up buttons. Cards cannot nest.",
  props: z.object({
    title: z.string().trim().min(1).max(200),
    children: z.array(content).min(1).max(12),
  }), component: null,
});
export const UiGrid = defineComponent({
  name: "Grid", description: "Responsive cards or metrics. A grid of pictures becomes a tabbed gallery. For daily itineraries, start each picture’s alt text with “Day 1 · ” or its localized equivalent. Place directly inside Stack.",
  props: z.object({ children: z.array(z.union([UiCard.ref, UiImage.ref, UiMetric.ref])).min(1).max(6) }), component: null,
});
export const UiStack = defineComponent({
  name: "Stack", description: "The root vertical layout of useful visuals and supporting text.",
  props: z.object({ children: z.array(z.union([UiCard.ref, UiGrid.ref, content])).min(1).max(12) }),
  component: null,
});

export const openUiComponents = { Stack: UiStack, Card: UiCard, Text: UiText, Table: UiTable, Button: UiButton, Image: UiImage, Metric: UiMetric, BarChart: UiBarChart, Steps: UiSteps, Grid: UiGrid,
  Flow: UiFlow, FlowStep: UiFlowStep, StatGrid: UiStatGrid, Stat: UiStat, ItemList: UiItemList, Item: UiItem, Link: UiLink };
export const openUiLibrary = createLibrary({
  components: Object.values(openUiComponents), root: "Stack",
  componentGroups: [
    { name: "Layout", components: ["Stack", "Grid", "Card", "Text"] },
    { name: "Pictures and data", components: ["Image", "Metric", "StatGrid", "Stat", "BarChart", "Table", "Steps"] },
    { name: "Explanations", components: ["Flow", "FlowStep"] },
    { name: "Recommendations", components: ["ItemList", "Item", "Link"] },
    { name: "Follow-up", components: ["Button"] },
  ],
});

export const openUiExample = 'root = Stack([chart, next])\nchart = BarChart("Distance", ["Valley", "Ridge"], ["9", "14"], "km")\nnext = Button("Compare climbs", "Compare the elevation gain of these routes.")';

// Use the renderer's signatures. The SDK's full prompt also describes
// expressions and streaming, which the static validator does not accept.
const componentGuide = Object.values(openUiLibrary.toSpec().components)
  .map(component => component.signature)
  .join("\n");

export function openUiInstructions(): string {
  return [
    "# Website answers",
    "Proactively compose useful OpenUI for explanations, comparisons and choices. Use plain text for simple answers or on request. Deliver supported interactions directly in this chat with prepare_response.openui. Put a standalone conclusion and key caveats in text. Telegram links to the visual, so avoid repeating its details. Match labels, captions, button messages and prepare_response.openui_language (en, ru, uk) to the answer.",
    "A Button sends a follow-up message. Offer at most one. For unsupported interactions such as custom JavaScript, explain the limit and offer a standalone HTML file. Send it only on request or acceptance.",
    "Use Flow for causes (issue for failure, warning for risk, success for a fix), StatGrid for related facts, BarChart for nonnegative comparisons and Table for signed or exact values. Reserve Steps for genuine sequences. Avoid restyling lists. Combine complementary views only. Check values and units against evidence.",
    'Use ItemList for recommendations. Explain each fit and cite verified public HTTPS links without credentials or tokens, preferably official pages or maps. When appearance matters, find, inspect and attach real photos of the specific options. Disclose uncertain dates or locations. Use "" for a missing thumbnail. Show each picture once, in a Grid of captioned Images for galleries. Use file:UUID from this chat. For workspace images call create_file, use its file_id and keep the file attached.',
    "Start with root = Stack([...]). One assignment per line, no fences. Use all positional arguments in order. Only JSON double-quoted strings, arrays, component calls and named references. No expressions or markup. Names start with a lowercase letter, are unique, reachable and acyclic.",
    "Max 64 assignments, 12 children per Stack or Card, 6 per Grid, 12 images including thumbnails, 8 table columns and 40 rows. Nest FlowStep in Flow, Stat in StatGrid, Item in ItemList and Link in Item. Match row widths and paired array lengths. Provide one quoted decimal per bar (up to 12 integer and 6 fractional digits).",
    componentGuide,
    "Syntax example using fictional data",
    openUiExample,
  ].join("\n\n");
}
