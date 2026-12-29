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
    expect(callbacks.receive(start)).toEqual({ payload: "" });
    expect(() => callbacks.receive(start)).toThrow();
    expect(() => callbacks.approve({ id, payload: "wrong" })).toThrow();
    expect(() => callbacks.approve({ id, payload, url: "https://example.invalid" })).toThrow();
    expect(callbacks.receive(poll)).toEqual({ payload: "" });
    callbacks.approve({ id, payload });
    expect(() => callbacks.approve({ id, payload })).toThrow();
    expect(callbacks.receive(poll)).toEqual({ payload });
    time.mockReturnValue(190_000);
    expect(() => callbacks.receive(poll)).toThrow();
    expect(() => callbacks.approve({ id, payload })).toThrow();
    callbacks.receive(start);
    callbacks.clear();
    expect(() => callbacks.receive(poll)).toThrow();
  } finally { time.mockRestore(); }
});
