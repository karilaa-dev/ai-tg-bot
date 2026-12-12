import { fixtureUuid } from "./uuid-fixtures.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GenerativeResponse } from "../../src/web/client/openui-response.js";

it("contains partial, malformed, and unsupported programs so the surrounding fallback remains usable", () => {
  for (const source of ['root = Stack([', 'root = Stack([Html("<img src=x onerror=alert(1)>")])', 'root = Stack([root])']) {
    const html = renderToStaticMarkup(createElement("div", null, "Fallback answer", createElement(GenerativeResponse, { source })));
    expect(html).toBe("<div>Fallback answer</div>");
  }
});

it("disables follow-up controls when the surrounding view cannot send messages", () => {
  const html = renderToStaticMarkup(createElement(GenerativeResponse, { source: 'root = Stack([Button("More", "Show more")])' }));
  expect(html).toContain('disabled=""');
});

it("keeps image descriptions visible without an authenticated source and never puts file references in img URLs", () => {
  const source = `root = Stack([Image("file:${fixtureUuid(42)}", "A lake <script>alert(1)</script>", "Trail photograph")])`;
  const html = renderToStaticMarkup(createElement(GenerativeResponse, { source, language: "ru" }));
  expect(html).toContain("Trail photograph");
  expect(html).toContain("Изображение недоступно");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain('<img');
  expect(html).not.toContain('src="file:');
  expect(html).not.toContain("<script");
});

it("shows one primary suggestion and keeps additional actions in a menu", () => {
  const source = 'root = Stack([Card("Route", [Button("Map", "Show the map")]), Button("Budget", "Estimate costs")])';
  const html = renderToStaticMarkup(createElement(GenerativeResponse, { source, onAction: () => {} }));
  expect(html.match(/reply-follow-up/g)).toHaveLength(1);
  expect(html).toContain("Map");
  expect(html).toContain("More suggestions");
});
