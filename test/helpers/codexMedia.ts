import { audioFixture } from "./audio.js";

export const TEST_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAYUlEQVR4nO3PwQkAIBDAsBPcf2RxCB9BaCZo18yZn20d8KoBrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0B7QIAvgH8QfXzRgAAAABJRU5ErkJggg==", "base64");

export function codexMedia() {
  return [
    ["audio", "voice.ogg", audioFixture(), "audio/ogg"],
    ["image", "photo.png", TEST_PNG, "image/png"],
  ] as const;
}
