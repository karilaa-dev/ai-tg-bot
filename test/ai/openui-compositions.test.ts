import { fixtureUuid } from "./uuid.js";
import { UiItem, UiLink } from "../../src/openui/library.js";
import { describe, expect, it } from "vitest";
import { validateOpenUi, safeOpenUi } from "../../src/openui/validate.js";

const flowStep = 'FlowStep("Root cause", "The invalid certificate rejected new connections.", "issue")';
const stat = 'Stat("12 min", "Outage", "issue")';
const item = 'Item("Restaurant", "file:00000000-0000-4000-8000-000000000042", ["Dumplings", "Downtown"], "A suitable shared meal.", [Link("Source", "https://example.com/place")])';

describe("trusted visual compositions", () => {
  it("accepts linked recommendation rows, causal chains and evidence panels together", () => {
    const source = `root = Stack([Flow("Cause and effect", [${flowStep},FlowStep("Recovered", "Renewing the certificate restored access.", "success")], ""),StatGrid("Evidence", [${stat},Stat("0", "Lost records", "default")], "Measured during the incident."),ItemList("Places", [${item}])])`;
    const normalized = validateOpenUi(source);
    expect(validateOpenUi(normalized)).toBe(normalized);
  });

  it.each([
    `root = Stack([${flowStep}])`,
    `root = Stack([Card("Wrong placement", [${stat}])])`,
    `root = Stack([${item}])`,
    'root = Stack([Link("Source", "https://example.com")])',
    `root = Stack([Flow("Wrong child", [${flowStep},Text("not a step")], "")])`,
    `root = Stack([StatGrid("Wrong child", [${stat},${flowStep}], "")])`,
    `root = Stack([ItemList("Wrong child", [${stat}])])`,
    'root = Stack([ItemList("Wrong link", [Item("Name", "", [], "", [Text("not a link")])])])',
    `root = Stack([Grid([ItemList("Wrong layout", [${item}])])])`,
    `root = Stack([Flow("Too short", [${flowStep}], "")])`,
    `root = Stack([StatGrid("Too short", [${stat}], "")])`,
    'root = Stack([Flow("Wrong status", [FlowStep("A", "", "red"),FlowStep("B", "", "default")], "")])',
  ])("rejects malformed component placement: %s", source => {
    expect(safeOpenUi(source)).toBeUndefined();
  });

  it("rejects an unsafe link nested inside a recommendation", () => {
    expect(safeOpenUi(`root = Stack([ItemList("Places", [${item.replace("https://example.com/place", "javascript:alert(1)")}])])`)).toBeUndefined();
  });

  it("rejects unsafe link targets and malformed thumbnails at the schema boundary", () => {
    for (const url of ["javascript:alert(1)", "http://example.org/", "https://user:pw@example.org/", "https://localhost/", "data:text/html,x", `/api/chat/threads/${fixtureUuid(1)}`, `file:${fixtureUuid(42)}`]) {
      expect(UiLink.props.safeParse({ label: "Source", url }).success, url).toBe(false);
    }
    expect(UiLink.props.safeParse({ label: "Source", url: "https://www.example.org/a?b=c#d" }).success).toBe(true);
    for (const image of ["https://example.org/a.png", "file:0", "/tmp/a.png", `file:${fixtureUuid(12)}abc`]) {
      expect(UiItem.props.safeParse({ title: "A", image, meta: [], description: "", links: [] }).success, image).toBe(false);
    }
  });

  it("counts thumbnails and gallery images together at the twelve-image limit", () => {
    const items = Array(8).fill(item).join(",");
    const image = 'Image("file:00000000-0000-4000-8000-000000000043", "Photo", "")';
    const source = (count: number) => `root = Stack([ItemList("Places", [${items}]),Grid([${Array(count).fill(image).join(",")}])])`;
    expect(safeOpenUi(source(4))).toBeDefined();
    expect(safeOpenUi(source(5))).toBeUndefined();
  });
});
