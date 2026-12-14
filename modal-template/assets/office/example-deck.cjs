const pptxgen = require("pptxgenjs");
const { picture, text, save } = require("/opt/office/node/pptx-helpers.cjs");

// Example data shared with example-report.py.
const ink = "143D35", green = "13725D", lime = "C6ED98", paper = "F5F5EB";
async function main() {
  const deck = new pptxgen();
  deck.layout = "LAYOUT_WIDE";
  deck.title = "Orchard harvest";
  deck.theme = { headFontFace: "Carlito", bodyFontFace: "Carlito", lang: "en-US" };

  const cover = deck.addSlide();
  cover.background = { color: ink };
  text(cover, "Orchard harvest", { x: 0.7, y: 0.55, w: 6, h: 0.65 },
    { fontSize: 28, bold: true, color: paper });
  text(cover, "+15%", { x: 0.62, y: 1.85, w: 6, h: 2.25 },
    { fontSize: 112, bold: true, color: lime });
  text(cover, "We collected 115 crates in week 2, up from 100 in week 1.",
    { x: 0.7, y: 4.3, w: 5.65, h: 1.55 }, { fontSize: 26, color: paper });
  if (process.argv[3]) {
    picture(cover, process.argv[3], {
      x: 6.95, y: 0, w: 6.38, h: 7.5, altText: process.argv[4] || "Orchard harvest",
    }, "crop");
  } else {
    // Keep the comparison editable when a photograph isn't supplied.
    for (const [i, count] of [100, 115].entries()) {
      const y = 2.3 + 1.5 * i;
      text(cover, `Week ${i + 1}     ${count} crates`,
        { x: 7.3, y, w: 5, h: 0.5 }, { fontSize: 20, color: paper });
      cover.addShape(deck.ShapeType.rect, {
        x: 7.3, y: y + 0.65, w: 5 * count / 115, h: 0.32,
        fill: { color: i ? lime : "73AB98" }, line: { transparency: 100 },
      });
    }
  }
  cover.addNotes("The two orchard blocks reported a combined increase of 15 crates.");

  const slide = deck.addSlide();
  slide.background = { color: paper };
  text(slide, "The north block added 12 of the 15 extra crates",
    { x: 0.7, y: 0.5, w: 12, h: 0.8 }, { fontSize: 34, bold: true, color: ink });
  const labels = ["North", "South"];
  slide.addChart(deck.ChartType.bar, [
    { name: "Week 1", labels, values: [60, 40] },
    { name: "Week 2", labels, values: [72, 43] },
  ], {
    x: 0.55, y: 1.7, w: 7.05, h: 4.85, barDir: "col", barGrouping: "clustered",
    chartColors: ["96BCAD", green], showLegend: true, legendPos: "b", legendFontSize: 16,
    showValue: true, dataLabelPosition: "outEnd", dataLabelFormatCode: "0", dataLabelFontBold: true,
    dataLabelFontFace: "Carlito", dataLabelFontSize: 16, catAxisLabelFontSize: 16, valAxisLabelFontSize: 13,
    catAxisLabelFontFace: "Carlito", valAxisLabelFontFace: "Carlito",
    catAxisLabelColor: ink, valAxisLabelColor: ink, valGridLine: { color: "D6DFD7" },
    valAxisMinVal: 0, valAxisMaxVal: 80, valAxisMajorUnit: 20, showTitle: false,
  });
  const header = ["Block", "Extra crates"].map(value => ({
    text: value, options: { bold: true, color: paper, fill: { color: ink } },
  }));
  slide.addTable([header, ["North", "12"], ["South", "3"], ["Total", "15"]], {
    x: 8.1, y: 1.85, w: 4.5, h: 2.7, fontFace: "Carlito", fontSize: 18, color: ink,
    margin: 0.12, valign: "middle", border: { pt: 0.6, color: "CBD7CC" }, autoPage: false,
  });
  text(slide, "Reserve 15 additional crate spaces if the second week’s pace holds.",
    { x: 8.1, y: 4.92, w: 4.6, h: 1.6 }, { color: green, fontSize: 21, bold: true });
  slide.addNotes("North rose from 60 to 72 crates. South rose from 40 to 43.");
  await save(deck, process.argv[2]);
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
