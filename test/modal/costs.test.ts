import { App, ModalClient } from "modal";
import { afterEach, expect, it, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { ModalCosts } from "../../src/modal/costs.js";

const day = 86_400_000;
const today = Date.UTC(2026, 10, 18);
let sdk: ModalClient;
afterEach(() => {
  sdk.close();
  vi.restoreAllMocks();
});

function setup() {
  vi.spyOn(Date, "now").mockReturnValue(today + 60_000);
  sdk = new ModalClient({ tokenId: "ak-synthetic", tokenSecret: "as-synthetic", environment: "test" });
  const lookup = vi.fn(async () => new App("ap-test", "test", "test", sdk));
  const request = vi.fn(async (_req: { pageToken?: string }) => ({
    groups: [{ tags: { volume: { value: "vo-1" } }, costStr: "0.012345" }], nextPageToken: "",
  }));
  Object.assign(sdk.cpClient, { sandboxGetTimeRangeStats: request });
  return { costs: new ModalCosts(loadTestConfig(), lookup), request, lookup };
}

it("requests UTC days by volume, shares reads and consumes all Modal stats pages", async () => {
  const { costs, request, lookup } = setup();
  request.mockResolvedValueOnce({
    groups: [{ tags: { volume: { value: "vo-2" } }, costStr: "0.007" }], nextPageToken: "page2",
  });
  const [first, second] = await Promise.all([costs.load([today]), costs.load([today])]);
  expect(first.get(today)).toEqual(new Map([["vo-2", 0.007], ["vo-1", 0.012345]]));
  expect(first).toEqual(second);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
    appId: "ap-test", since: new Date(today), until: undefined, groupByTags: ["volume"], tags: {}, pageToken: "page2",
  }));
  await costs.load([today, today - day]);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
    since: new Date(today - day), until: new Date(today),
  }));
  vi.mocked(Date.now).mockReturnValue(today + 121_000);
  await costs.load([today, today - day]);
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ since: new Date(today) }));
});

it("keeps incomplete stats pages out of reports and retries after backoff", async () => {
  const { costs, request } = setup();
  request.mockResolvedValueOnce({
    groups: [{ tags: { volume: { value: "vo-2" } }, costStr: "0.02" }], nextPageToken: "page2",
  }).mockRejectedValueOnce(new Error("unavailable"));
  expect(await costs.load([today])).toEqual(new Map());
  expect(await costs.load([today])).toEqual(new Map());
  expect(request).toHaveBeenCalledTimes(2);
  vi.mocked(Date.now).mockReturnValue(today + 400_000);
  expect((await costs.load([today])).get(today)).toEqual(new Map([["vo-1", 0.012345]]));
});

it("backs off only the failed day while other dates continue to refresh", async () => {
  const { costs, request, lookup } = setup();
  const older = today - 10 * day;
  request.mockRejectedValueOnce(new Error("historical stats unavailable"));
  expect(await costs.load([older])).toEqual(new Map());
  const report = await costs.load([older, today]);
  expect(report.has(older)).toBe(false);
  expect(report.get(today)?.get("vo-1")).toBe(0.012345);
  expect(request).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("shares the retry delay when the app lookup itself fails", async () => {
  const { costs, lookup } = setup();
  lookup.mockRejectedValueOnce(new Error("app unavailable"));
  expect(await costs.load([today - day])).toEqual(new Map());
  expect(await costs.load([today])).toEqual(new Map());
  expect(lookup).toHaveBeenCalledTimes(1);
  vi.mocked(Date.now).mockReturnValue(today + 400_000);
  expect((await costs.load([today])).get(today)?.get("vo-1")).toBe(0.012345);
});

it("lets one reader disconnect without cancelling shared stats", async () => {
  const { costs, request } = setup();
  const controller = new AbortController();
  const first = costs.load([today], controller.signal);
  const second = costs.load([today]);
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect((await second).get(today)?.get("vo-1")).toBe(0.012345);
  expect(request).toHaveBeenCalledTimes(1);
});
