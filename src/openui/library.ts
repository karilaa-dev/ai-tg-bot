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

export const openUiExamples = [
  'root = Stack([chain, impact])\nchain = Flow("Why the line stopped", [FlowStep("Belt slips", "The rollers lose traction.", "issue"), FlowStep("Feed stops", "No material reaches the cutter.", "default"), FlowStep("Tension restored", "The rollers grip again and feed resumes.", "success")], "")\nimpact = StatGrid("Impact", [Stat("12 min", "Downtime", "issue"), Stat("0", "Damaged parts", "default")], "")',
  'root = Stack([picks])\npicks = ItemList("Dinner", [Item("Dumpling kitchen", "file:00000000-0000-4000-8000-000000000123", ["Near the station"], "Shared plates suit a group with little time before the train.", [Link("Menu", "https://example.com/dumplings")]), Item("Garden terrace", "", ["Reservations"], "A quiet spot for a longer meal.", [])])',
  'root = Stack([chart, next])\nchart = BarChart("Walking distance", ["Valley", "Ridge"], ["9", "14"], "km")\nnext = Button("Compare the climbs", "Compare the elevation gain of these routes.")',
];

// The SDK's full language prompt advertises expressions and streaming that
// this static renderer rejects. Derive only the signatures from the schema.
const componentGuide = Object.values(openUiLibrary.toSpec().components)
  .map(component => `${component.signature} — ${component.description}`)
  .join("\n");

export function openUiInstructions(): string {
  return [
    "# Website answers",
    "This thread’s web creation origin is immutable, including when the user returns via Telegram. Prioritize the website experience. Proactively compose useful OpenUI for visual explanations, comparisons and choices. Do not wait for the user to request a visualization. A numbered list restyled as Steps is not a visualization. Skip UI for simple answers or when the user requests plain text.",
    "For an interactive request, deliver the interaction directly in this chat with finish_response.openui whenever the components below support it. Buttons send follow-up messages. If the request needs unsupported behavior such as custom JavaScript animation, explain the limit and offer a standalone HTML file. Only send HTML when requested or accepted.",
    "Put the conclusion and essential qualifications in finish_response.text so the answer stands alone. Let visuals carry the details. Telegram receives text, attachments and a link to the visualization. Do not duplicate visual content merely for Telegram compatibility. Match all labels, captions and button messages to the language of the AI response, not the account or website language. Set finish_response.openui_language to en, ru or uk accordingly.",
    "Choose the clearest view for the question. Use Flow for causes and consequences, marking the actual failure with issue and evidenced missed warnings with warning. Use StatGrid to show what measured values mean together. Compare quantities on a common scale with BarChart or use Table for exact values. Combine complementary views only.",
    "For recommendations, use ItemList with distinguishing facts, why each option fits and verified official or map links. When appearance matters, find, inspect and attach real photos of the specific options. Disclose uncertain location or age. Omit unverified details and use an empty image string if a suitable photo is unavailable. For picture requests, use a Grid of captioned Images. Show each photo once.",
    "For images use file:UUID from this chat. For a workspace image, first call create_file and use its returned file_id. Keep the file attached. A generated path is not a file_id. The usual permission rules for generation apply. Use only verified public HTTPS links without credentials or tokens.",
    "## Static syntax for finish_response.openui only",
    "Send UI source only in that argument, without code fences. Start with root = Stack([...]). Define one component per assignment line. Use all positional arguments in signature order. Only JSON double-quoted strings, static arrays, component calls and named component references are allowed. No expressions, reactive variables, functions, actions, markup, objects or unquoted literals. All names must be unique, reachable from root and acyclic.",
    "Limits are 64 statements, 12 root or card children, 6 grid children, 12 images including thumbnails, 8 table columns and 40 rows. Nest FlowStep in Flow, Stat in StatGrid, Item in ItemList and Link in Item. Match table widths and paired array lengths. Use one quoted nonnegative decimal per bar label, up to 12 integer and 6 fractional digits. Verify values and units against the evidence.",
    componentGuide,
    "## Fictional syntax examples",
    "Replace example facts, links and file IDs with evidence from the task.",
    ...openUiExamples,
  ].join("\n\n");
}
