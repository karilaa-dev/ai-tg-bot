import { expect, it, vi } from "vitest";
import { DeviceCallbacks } from "../../src/web/device-callback.js";

it("accepts one browser response only for a pending request and expires it even after delivery", () => {
  const time = vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    const callbacks = new DeviceCallbacks();
    const id = "a".repeat(64);
    const payload = "b".repeat(144);
    const start = { id, start: true }, poll = { id, start: false };
    expect(() => callbacks.approve({ id, payload })).toThrow();
    expect(callbacks.receive(start, "first")).toEqual({ payload: "" });
    expect(() => callbacks.receive(start, "first")).toThrow();
    expect(() => callbacks.approve({ id, payload: "wrong" })).toThrow();
    expect(() => callbacks.approve({ id, payload, url: "https://example.invalid" })).toThrow();
    expect(callbacks.receive(poll, "second")).toEqual({ payload: "" });
    callbacks.approve({ id, payload });
    expect(() => callbacks.approve({ id, payload })).toThrow();
    expect(callbacks.receive(poll, "second")).toEqual({ payload });
    time.mockReturnValue(190_000);
    expect(() => callbacks.receive(poll, "second")).toThrow();
    expect(() => callbacks.approve({ id, payload })).toThrow();
    callbacks.receive(start, "first");
    callbacks.clear();
    expect(() => callbacks.receive(poll, "second")).toThrow();
  } finally { time.mockRestore(); }
});

it("limits unapproved starts per source and frees slots on expiry", () => {
  vi.useFakeTimers();
  try {
    const callbacks = new DeviceCallbacks();
    const start = (n: number, source: string) => callbacks.receive({ id: n.toString(16).padStart(64, "0"), start: true }, source);
    for (let n = 0; n < 16; n++) start(n, "first");
    expect(() => start(16, "first")).toThrow(/Too many/);
    expect(start(16, "second")).toEqual({ payload: "" });
    vi.advanceTimersByTime(180_000);
    expect(start(17, "first")).toEqual({ payload: "" });
  } finally { vi.useRealTimers(); }
});
