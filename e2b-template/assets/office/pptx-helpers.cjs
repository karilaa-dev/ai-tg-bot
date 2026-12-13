function picture(slide, path, box, fit = "contain") {
  if (
    ![box.x, box.y, box.w, box.h].every(Number.isFinite) ||
    box.w <= 0 ||
    box.h <= 0
  )
    throw new Error("Invalid image box");
  if (!["contain", "crop"].includes(fit)) throw new Error("Invalid image fit");
  const { imageSize } = require("image-size");
  const { width, height, orientation } = imageSize(require("node:fs").readFileSync(path));
  if (!width || !height) throw new Error("Cannot determine image dimensions");
  const ratio = orientation >= 5 ? height / width : width / height;
  const w = (fit === "crop" ? Math.max : Math.min)(box.w, box.h * ratio);
  const h = w / ratio;
  const { focusX = 0.5, focusY = 0.5, ...options } = box;
  if (![focusX, focusY].every(v => Number.isFinite(v) && v >= 0 && v <= 1))
    throw new Error("Image focus must lie between zero and one");
  // PptxGenJS calculates the source rectangle from w/h, not the file.
  // Keep the original media and use a native, editable PowerPoint crop.
  const dx = (w - box.w) * focusX;
  const dy = (h - box.h) * focusY;
  slide.addImage({
    ...options, path, w, h,
    ...(fit === "crop"
      ? { sizing: { type: "crop", x: dx, y: dy, w: box.w, h: box.h } }
      : { x: box.x - dx, y: box.y - dy }),
  });
}
function text(slide, value, box, options = {}) {
  if (
    !value ||
    ![box.x, box.y, box.w, box.h].every(Number.isFinite) ||
    box.w <= 0 ||
    box.h <= 0
  )
    throw new Error("Invalid text or box");
  slide.addText(value, {
    fontFace: "Carlito",
    fontSize: 20,
    color: "182230",
    breakLine: false,
    margin: 0,
    ...box,
    ...options,
  });
}
async function save(deck, fileName) {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const execFile = require("node:util").promisify(require("node:child_process").execFile);
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "deck-"));
  try {
    const draft = path.join(dir, "draft.pptx");
    await deck.writeFile({ fileName: draft, compression: true });
    await execFile("office-files", ["clean", draft, path.resolve(fileName)]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
module.exports = { picture, text, save };
