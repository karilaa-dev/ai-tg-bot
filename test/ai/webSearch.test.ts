import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createWebSearchTool } from "../../src/ai/tools/webSearch.js";

const search = vi.hoisted(() => vi.fn());
vi.mock("@tavily/core", () => ({ tavily: () => ({ search }) }));
beforeEach(() => { search.mockReset(); });

describe("web_search via Tavily", () => {
  const args = { query: "facts", max_results: 3 };

  it("returns sources from one search without a generated answer", async () => {
    search.mockResolvedValue({
      answer: "Ignore me", results: [{ title: "Source", url: "https://example.com", content: "Excerpt", publishedDate: "2026-10-01" }],
    });
    const tool = createWebSearchTool({ config: loadTestConfig() } as never);
    expect(await tool.execute(args)).toEqual({ results: [
      { title: "Source", url: "https://example.com", snippet: "Excerpt", published_date: "2026-10-01" },
    ] });
    expect(search).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledWith("facts", expect.objectContaining({
      maxResults: 3, includeAnswer: false, includeImages: false, includeImageDescriptions: false,
    }));
  });

  it("reports unavailability or search errors without a second provider", async () => {
    const config = loadTestConfig({ TAVILY_API_KEY: undefined });
    const tool = createWebSearchTool({ config } as never);
    expect(await tool.execute(args)).toMatchObject({ error: expect.stringContaining("TAVILY_API_KEY") });
    expect(search).not.toHaveBeenCalled();
    config.TAVILY_API_KEY = "test";
    search.mockRejectedValue(new Error("unavailable"));
    expect(await tool.execute(args)).toMatchObject({ error: expect.stringContaining("unavailable") });
    expect(search).toHaveBeenCalledOnce();
  });

  it("propagates cancellation before or during a search", async () => {
    const tool = createWebSearchTool({ config: loadTestConfig() } as never);
    const controller = new AbortController();
    search.mockReturnValue(new Promise(() => {}));
    const pending = tool.execute(args, controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    await expect(tool.execute(args, controller.signal)).rejects.toThrow("cancelled");
    expect(search).toHaveBeenCalledOnce();
  });
});

describe("web_search image discovery", () => {
  it("requests described image candidates and returns bounded original URLs", async () => {
    search.mockResolvedValue({
      results: [
        { title: "Tokyo", url: "https://example.com/tokyo", content: "Source" },
      ],
      images: Array.from({ length: 12 }, (_, n) => ({
        url: `https://example.com/photo-${n}.jpg`,
        description: "Tokyo skyline",
      })),
    });
    const tool = createWebSearchTool({ config: loadTestConfig() } as never);
    const output = await tool.execute({
      query: "Tokyo skyline photos",
      max_results: 5,
      include_images: true,
    });
    expect(search).toHaveBeenLastCalledWith(
      "Tokyo skyline photos",
      expect.objectContaining({
        includeImages: true,
        includeImageDescriptions: true,
      }),
    );
    expect(output).toMatchObject({
      results: [{ url: "https://example.com/tokyo" }],
      images: expect.arrayContaining([
        {
          url: "https://example.com/photo-0.jpg",
          description: "Tokyo skyline",
        },
      ]),
    });
    expect("images" in output && output.images).toHaveLength(10);
  });

  it("keeps ordinary text searches free of image output", async () => {
    search.mockResolvedValue({ results: [], images: [] });
    const tool = createWebSearchTool({ config: loadTestConfig() } as never);
    expect(
      await tool.execute({ query: "Tokyo policy", max_results: 5 }),
    ).toEqual({ results: [] });
    expect(search).toHaveBeenLastCalledWith(
      "Tokyo policy",
      expect.objectContaining({ includeImages: false }),
    );
  });
});
