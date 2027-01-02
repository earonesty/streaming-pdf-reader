import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { reorderBidiLines } from "../../src/content/bidi.js";
import { type ExtractedPage, memorySource, openPdf, type TextSpan } from "../../src/index.js";
import { fileSource } from "../../src/node.js";
import { extractText, structurePage, tableToHtml, tableToRows } from "../../src/structure/index.js";
import { imageFixtures, syntheticImagePdf } from "../helpers/synthetic-images.js";

describe("structured extraction quality gate", () => {
  it("reconstructs aligned rows and formats tabular data deterministically", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 300,
      height: 300,
      rotate: 0,
      spans: [
        span("Item", 20, 250, 35),
        span("Price", 180, 250, 35),
        span("Socks", 20, 230, 40),
        span("$28", 180, 230, 25),
        span("Hat", 20, 210, 22),
        span("$12, sale", 180, 210, 55),
      ],
    };

    const structured = structurePage(page);
    expect(structured.lines.map((line) => line.text)).toEqual([
      "Item Price",
      "Socks $28",
      "Hat $12, sale",
    ]);
    expect(structured.tables).toHaveLength(1);
    const table = structured.tables[0];
    if (!table) throw new Error("expected a table");
    expect(tableToRows(table)).toEqual([
      ["Item", "Price"],
      ["Socks", "$28"],
      ["Hat", "$12, sale"],
    ]);
    expect(tableToHtml(table)).toBe(
      "<table><tr><th>Item</th><th>Price</th></tr><tr><td>Socks</td><td>$28</td></tr><tr><td>Hat</td><td>$12, sale</td></tr></table>",
    );
  });

  it("orders row-wide span runs as sustained reading columns", () => {
    const page = columnPage(true);

    expect(structurePage(page, { minimumTableRows: 99 }).lines.map((line) => line.text)).toEqual(
      columnMajorText(),
    );
  });

  it("extracts plain text in column reading order and prefers selectable text", async () => {
    const page = columnPage(true);
    const ocr = async () => {
      throw new Error("OCR should only run on pages without selectable text");
    };
    const scan = await openPdf(
      memorySource(syntheticImagePdf({ id: "scan", width: 2, height: 2 })),
    );
    try {
      page.images = (await scan.getPage(0)).images;
      expect(page.images).toHaveLength(1);
      await expect(extractText(page, { ocr, minimumTableRows: 99 })).resolves.toBe(
        columnMajorText().join("\n"),
      );
    } finally {
      scan.close();
    }
  });

  it("keeps RTL spans in logical order on each baseline", async () => {
    const rtl = (text: string, x: number, y: number) => ({
      ...span(text, x, y, 20),
      direction: "rtl" as const,
    });
    const page: ExtractedPage = {
      number: 1,
      width: 200,
      height: 200,
      rotate: 0,
      spans: [rtl("שלום", 90, 120), rtl("עולם", 60, 120), rtl("אב", 40, 120), rtl("סוף", 80, 100)],
    };
    expect(structurePage(page).lines.map((line) => line.text)).toEqual(["שלום עולםאב", "סוף"]);
    await expect(extractText(page)).resolves.toBe("שלום עולםאב\nסוף");
  });

  it("measures contiguous Hebrew chunks before bidi anchoring", async () => {
    const page: ExtractedPage = {
      number: 1,
      width: 200,
      height: 200,
      rotate: 0,
      spans: reorderBidiLines(
        Array.from("דגבא", (text, i) => span(text, 20 + i * 7.22, 100, 7.22)),
      ),
    };
    await expect(extractText(page)).resolves.toBe("אבגד");
    expect(page.spans[0]?.bounds.x).toBe(20);
  });

  it("keeps a single Hebrew chunk at its original position for layout", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 200,
      height: 200,
      rotate: 0,
      spans: reorderBidiLines([span("בא דג", 20, 100, 40, 10)]),
    };
    expect(page.spans[0]?.bounds.x).toBeCloseTo(20.35);
    expect(structurePage(page).lines[0]?.bounds.x).toBe(20);
  });

  it.each([
    ["א ב ג ד", "א ב ג ד", "ד ג ב א"],
    ["با تث جح خد", "اب ثت حج دخ", "اب ثت حج دخ"],
  ])(
    "orders table cells by position after bidi reordering for %s",
    async (visual, geometric, logical) => {
      const page: ExtractedPage = {
        number: 1,
        width: 400,
        height: 200,
        rotate: 0,
        spans: reorderBidiLines(
          [150, 130, 110].flatMap((y) =>
            visual.split(" ").map((text, i) => span(text, 20 + 100 * i, y, 20, 10)),
          ),
        ),
      };
      const { tables } = structurePage(page);
      expect(tables).toHaveLength(1);
      const table = tables[0];
      if (!table) throw new Error("missing RTL table");
      expect(table.columns).toEqual([20, 120, 220, 320]);
      expect(tableToRows(table)).toEqual(Array.from({ length: 3 }, () => geometric.split(" ")));
      await expect(extractText(page)).resolves.toBe([logical, logical, logical].join("\n"));
    },
  );

  it("keeps Hebrew fragments in logical order and spaces words inside ruled cells", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 200,
      height: 200,
      rotate: 0,
      paths: [170, 140, 110].map((y) => ({ d: `M10 ${y}L190 ${y}`, stroke: "#000000" })),
      spans: reorderBidiLines(
        [150, 120].flatMap((y) => [
          span("ב", 20, y, 7),
          span("א", 27, y, 7),
          span("ד", 120, y, 7),
          span("ג", 132, y, 7),
        ]),
      ),
    };
    const table = structurePage(page).tables[0];
    if (!table) throw new Error("missing ruled table");
    expect(table.reasons).toContain("horizontal-row-rules");
    expect(tableToRows(table)).toEqual([
      ["אב", "ג ד"],
      ["אב", "ג ד"],
    ]);
    expect(table.cells[0]?.spans.map((part) => part.text)).toEqual(["א", "ב"]);
  });

  it("keeps English chunks in order within Hebrew lines and ruled cells", async () => {
    const page: ExtractedPage = {
      number: 1,
      width: 250,
      height: 200,
      rotate: 0,
      paths: [170, 140, 110].map((y) => ({ d: `M10 ${y}L240 ${y}`, stroke: "#000000" })),
      spans: reorderBidiLines(
        [150, 120].flatMap((y) => [
          span("Hello", 20, y, 30),
          span("world", 55, y, 30),
          span("!", 85, y, 4),
          span("םלוע", 125, y, 28),
          span("םולש", 160, y, 28),
          span("םכל", 195, y, 21),
        ]),
      ),
    };
    const line = "לכם שלום עולם Hello world!";
    expect(structurePage(page).lines.map((item) => item.text)).toEqual([line, line]);
    await expect(extractText(page)).resolves.toBe([line, line].join("\n"));
    expect(structuredTableRows(page)).toEqual([
      ["Hello world!", "עולם", "שלום", "לכם"],
      ["Hello world!", "עולם", "שלום", "לכם"],
    ]);
  });

  it("separates adjacent RTL cells in a mixed-direction table", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 400,
      height: 200,
      rotate: 0,
      spans: [150, 130, 110].flatMap((y) => [
        span("ID", 20, y, 20),
        { ...span("אב", 120, y, 20), direction: "rtl" as const },
        { ...span("גד", 220, y, 20), direction: "rtl" as const },
      ]),
    };
    expect(structuredTableRows(page)).toEqual(Array.from({ length: 3 }, () => ["ID", "אב", "גד"]));
  });

  it("passes grayscale scans to OCR as RGB pixels", async () => {
    const fixture = imageFixtures.find((item) => item.id === "gray-8bit");
    if (!fixture) throw new Error("missing grayscale fixture");
    const scan = await openPdf(memorySource(syntheticImagePdf(fixture)));
    try {
      const page = await scan.getPage(0);
      await expect(
        extractText(page, {
          async ocr(image) {
            expect(image.format).toBe("rgb");
            expect(image.data).toEqual(
              Uint8Array.of(0, 0, 0, 80, 80, 80, 160, 160, 160, 240, 240, 240),
            );
            return "scan";
          },
        }),
      ).resolves.toBe("scan");
    } finally {
      scan.close();
    }
  });

  it("passes rendered image placement and page rotation to OCR in drawing order", async () => {
    const scan = await openPdf(
      memorySource(
        syntheticImagePdf({
          id: "rotated-scan",
          width: 2,
          height: 2,
          pageEntries: "/Rotate 180",
          content: "q 200 0 0 80 0 80 cm /Im Do Q q 200 0 0 80 0 0 cm /Im Do Q",
        }),
      ),
    );
    try {
      const page = await scan.getPage(0);
      expect(page.spans).toEqual([]);
      await expect(extractText(page)).resolves.toBe("");
      const placements: number[] = [];
      let releaseFirst!: () => void;
      const firstScan = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const result = extractText(page, {
        async ocr(image, metadata) {
          expect(metadata.rotate).toBe(180);
          expect(image.data).toHaveLength(12);
          const y = image.transform[5];
          placements.push(y);
          if (y === 80) await firstScan;
          return y === 80 ? "  Lease agreement\nTerm: one year  " : "  ";
        },
      });
      await Promise.resolve();
      expect(placements).toEqual([80]);
      releaseFirst();
      await expect(result).resolves.toBe("Lease agreement\nTerm: one year");
      expect(placements).toEqual([80, 0]);
      const error = new Error("recognizer failed");
      await expect(
        extractText(page, {
          async ocr() {
            throw error;
          },
        }),
      ).rejects.toBe(error);
    } finally {
      scan.close();
    }
  });

  it("keeps inferred table rows intact inside a reading-column band", () => {
    const page = columnPage(false);
    page.spans.push(
      span("Item", 20, 110, 45),
      span("Qty", 130, 110, 35),
      span("Price", 240, 110, 45),
      span("Widget", 20, 95, 55),
      span("2", 130, 95, 10),
      span("$10", 240, 95, 30),
      span("Gadget", 20, 80, 55),
      span("3", 130, 80, 10),
      span("$12", 240, 80, 30),
    );

    const structured = structurePage(page);
    expect(structured.lines.slice(-3).map((line) => line.text)).toEqual([
      "Item Qty Price",
      "Widget 2 $10",
      "Gadget 3 $12",
    ]);
    expect(tableToRows(structured.tables[0] as never)).toEqual([
      ["Item", "Qty", "Price"],
      ["Widget", "2", "$10"],
      ["Gadget", "3", "$12"],
    ]);
  });

  it("leaves a narrow footer after the bounded reading-column region", () => {
    const page = columnPage(false);
    page.spans.push(span("Page 1 of 3 - confidential", 20, 20, 125));

    expect(structurePage(page, { minimumTableRows: 99 }).lines.map((line) => line.text)).toEqual([
      ...columnMajorText(),
      "Page 1 of 3 - confidential",
    ]);
  });

  it("recovers word spaces from embedded font metrics", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 612,
      height: 792,
      rotate: 0,
      spans: [
        span("All", 275.213, 635.232, 12.304, 9.35, "F1"),
        span("swimming", 292.126, 635.232, 40.428, 9.35, "F1"),
        span("pools", 338.897, 635.232, 21.093, 9.35, "F1"),
        span("and", 365.623, 635.232, 13.867, 9.35, "F1"),
        span("any", 383.998, 635.232, 13.476, 9.35, "F1"),
        span("ornamental", 402.372, 635.232, 43.553, 9.35, "F1"),
        span("pool", 452.484, 635.232, 17.187, 9.35, "F1"),
        span("with", 474.408, 635.232, 17.382, 9.35, "F1"),
        span("a", 496.541, 635.232, 4.297, 9.35, "F1"),
        span("depth", 504.684, 635.232, 21.288, 9.35, "F1"),
      ],
    };

    expect(structurePage(page).lines[0]?.text).toBe(
      "All swimming pools and any ornamental pool with a depth",
    );
  });

  it("preserves word fragments in the Atlantic Beach spacing regression", async () => {
    const source = await fileSource(
      fileURLToPath(new URL("../fixtures/atlantic-beach-page-150.pdf", import.meta.url)),
    );
    const pdf = await openPdf(source);
    try {
      const lines = structurePage(await pdf.getPage(0)).lines.map((line) => line.text);
      expect(lines).toContain("Agenda Item #5.A.");
      expect(lines).toContain("Page 150 of 300");
      expect(lines).toContain("Sec. 24-164 Swimming Pools (c) Fences:");
      expect(lines).toContain("All swimming pools and any ornamental pool with a depth");
    } finally {
      pdf.close();
      await source.close();
    }
  });

  it("reconstructs Pompano agenda rows painted out of visual order", async () => {
    const source = await fileSource(
      fileURLToPath(
        new URL("../fixtures/pompano-unsafe-structures-sept-2026.pdf", import.meta.url),
      ),
    );
    const pdf = await openPdf(source);
    try {
      const structured = structurePage(await pdf.getPage(0));
      const lines = structured.lines.map((line) => line.text);
      expect(lines).toContain("1. 25-08000002 CANNER, SCOTT F 1670 NW 1 TERRACE C. RIZZUTO");
      expect(lines).toContain(
        "2. 26-08000022 ELUSMA, FRANCELENE ELUSMA, JOREL 2511 NE 3 TERRACE C. RIZZUTO",
      );
      expect(
        structured.blocks
          .filter((block) => block.type === "list")
          .flatMap((block) => block.items.map((item) => item.text)),
      ).toEqual([
        "25-08000002 CANNER, SCOTT F 1670 NW 1 TERRACE C. RIZZUTO",
        "26-08000022 ELUSMA, FRANCELENE ELUSMA, JOREL 2511 NE 3 TERRACE C. RIZZUTO",
      ]);
    } finally {
      pdf.close();
      await source.close();
    }
  });

  it("derives coherent rows from a rotated Derby enforcement register", async () => {
    const source = await fileSource(
      fileURLToPath(new URL("../fixtures/derby-rotated-register.pdf", import.meta.url)),
    );
    const pdf = await openPdf(source);
    try {
      const page = await pdf.getPage(0);
      expect(page.rotate).toBe(90);
      const lines = structurePage(page).lines.map((line) => line.text);
      expect(lines).toContain("Address / location Authorisation");
      expect(lines).toContain("Land at 76-78 Osmaston Road,");
      expect(lines).toContain("Derby");
      expect(
        lines.some(
          (line) =>
            line.startsWith("The following condi") &&
            line.endsWith("of the Planning Permission has not been complied with:-"),
        ),
      ).toBe(true);
      expect(lines.some((line) => line === "A" || line === "ddress / location")).toBe(false);
      expect(structuredTableRows(page)).toEqual(
        expect.arrayContaining([
          expect.arrayContaining([
            "Address / location",
            "Issue Date",
            "Service Date",
            "Summary of Breach",
          ]),
          expect.arrayContaining([
            "Land at 76-78 Osmaston Road, Derby",
            "01/10/1996",
            expect.stringContaining("The following condi"),
          ]),
        ]),
      );
    } finally {
      pdf.close();
      await source.close();
    }
  });

  it.each([
    {
      rotate: 90 as const,
      first: { x: 80, y: 20, transform: [0, -1, 1, 0] as TextSpan["transform"] },
      second: { x: 80, y: 55, transform: [0, -1, 1, 0] as TextSpan["transform"] },
    },
    {
      rotate: 180 as const,
      first: { x: 80, y: 120, transform: [-1, 0, 0, -1] as TextSpan["transform"] },
      second: { x: 45, y: 120, transform: [-1, 0, 0, -1] as TextSpan["transform"] },
    },
    {
      rotate: 270 as const,
      first: { x: 20, y: 180, transform: [0, 1, -1, 0] as TextSpan["transform"] },
      second: { x: 20, y: 145, transform: [0, 1, -1, 0] as TextSpan["transform"] },
    },
  ])("normalizes $rotate-degree page geometry before grouping rows", async (fixture) => {
    const page: ExtractedPage = {
      number: 1,
      width: 100,
      height: 200,
      rotate: fixture.rotate,
      spans: [
        {
          ...span("Hello", fixture.first.x, fixture.first.y, 30, 10),
          transform: fixture.first.transform,
        },
        {
          ...span("world", fixture.second.x, fixture.second.y, 30, 10),
          transform: fixture.second.transform,
        },
      ],
    };

    expect(structurePage(page).lines.map((line) => line.text)).toEqual(["Hello world"]);
    await expect(extractText(page)).resolves.toBe("Hello world");
  });

  it("keeps hyphen continuations and styled word fragments joined", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 300,
      height: 100,
      rotate: 0,
      spans: [
        span("24-", 10, 50, 14, 10, "F1"),
        span("164", 24.5, 50, 14, 10, "F1"),
        span("(", 43, 50, 4, 10, "F1"),
        span("c", 49, 50, 5, 10, "F1"),
        span(")", 55, 50, 4, 10, "F1"),
        span("hel", 70, 50, 14, 10, "Regular"),
        span("lo", 84, 50, 9, 10, "Bold"),
      ],
    };

    expect(structurePage(page).lines[0]?.text).toBe("24-164 (c) hello");
  });

  it("restores narrow proportional-font word gaps", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 300,
      height: 100,
      rotate: 0,
      spans: [
        span("compiled", 20, 50, 33.373, 8.966, "NimbusRomNo9L-Regu"),
        span("twice,", 55.139, 50, 21.663, 8.966, "NimbusRomNo9L-Regu"),
        span("and", 78.577, 50, 12.947, 8.966, "NimbusRomNo9L-Regu"),
        span("both", 93.3, 50, 15.942, 8.966, "NimbusRomNo9L-Regu"),
      ],
    };

    expect(structurePage(page).lines[0]?.text).toBe("compiled twice, and both");
  });

  it("uses repeated alignments to recover narrow table columns and wrapped cells", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 300,
      height: 200,
      rotate: 0,
      spans: [
        span("Tag", 20, 150, 15, 9),
        span("JS Type", 45, 150, 32, 9),
        span("Description", 98, 150, 45, 9),
        span("000", 20, 138, 15, 9),
        span("object", 45, 138, 25, 9),
        span("pointer to handle", 98, 138, 70, 9),
        span("010", 20, 126, 15, 9),
        span("number", 45, 126, 28, 9),
        span("pointer to double", 98, 126, 72, 9),
        span("110", 20, 114, 15, 9),
        span("boolean", 45, 114, 30, 9),
        span("enumeration", 98, 114, 48, 9),
        span("null or undefined", 45, 102, 65, 9),
      ],
    };

    expect(tableToRows(structurePage(page).tables[0] as never)).toEqual([
      ["Tag", "JS Type", "Description"],
      ["000", "object", "pointer to handle"],
      ["010", "number", "pointer to double"],
      ["110", "boolean null or undefined", "enumeration"],
    ]);
  });

  it("restores spaces between single-letter font fragments when geometry shows a word gap", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 100,
      height: 100,
      rotate: 0,
      spans: [span("a", 10, 50, 4, 9), span("k", 16, 50, 4, 9), span("ey", 20, 50, 8, 9)],
    };
    expect(structurePage(page).lines[0]?.text).toBe("a key");
  });

  it("keeps superscripts attached to their visual text line", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 300,
      height: 100,
      rotate: 0,
      spans: [
        span("Andreas Gal", 20, 50, 55, 11, "Regular"),
        { ...span("*", 75, 54, 4, 8, "Symbol"), bounds: { x: 75, y: 54, width: 4, height: 8 } },
        span(", Brendan Eich", 80, 50, 66, 11, "Regular"),
        {
          ...span("*", 146, 54, 4, 8, "Symbol"),
          bounds: { x: 146, y: 54, width: 4, height: 8 },
        },
      ],
    };

    expect(structurePage(page).lines.map((line) => line.text)).toEqual([
      "Andreas Gal*, Brendan Eich*",
    ]);
  });

  it("distinguishes discretionary wraps from compound-name hyphens", () => {
    const page: ExtractedPage = {
      number: 1,
      width: 300,
      height: 200,
      rotate: 0,
      spans: [
        span("ordinary wrap splits representa-", 20, 150, 150, 10),
        span("tion across lines.", 20, 138, 80, 10),
        span("Identifiers include 3d-", 20, 110, 90, 10),
        span("raytrace and date-format-", 20, 98, 120, 10),
        span("tofte in prose.", 20, 86, 60, 10),
      ],
    };

    const paragraphs = structurePage(page)
      .blocks.filter((block) => block.type === "paragraph")
      .map((block) => block.text);
    expect(paragraphs).toContain("ordinary wrap splits representation across lines.");
    expect(paragraphs).toContain("Identifiers include 3d-raytrace and date-format-tofte in prose.");
  });

  it("groups vertical spans into right-to-left columns and top-to-bottom text", () => {
    const vertical = (text: string, x: number, y: number): TextSpan => ({
      ...span(text, x, y, 10, 10, "F1"),
      bounds: { x, y, width: 10, height: 10 },
      direction: "ttb",
    });
    const page: ExtractedPage = {
      number: 1,
      width: 200,
      height: 200,
      rotate: 0,
      spans: [vertical("語", 100, 80), vertical("日", 120, 100), vertical("本", 120, 90)],
    };
    const structured = structurePage(page);
    expect(structured.lines.map((line) => line.text)).toEqual(["日本", "語"]);
    expect(structured.lines[0]?.reasons).toEqual(["shared-vertical-axis"]);
    expect(structured.tables).toEqual([]);
  });
});

function span(
  text: string,
  x: number,
  y: number,
  width: number,
  fontSize = 12,
  fontName?: string,
): TextSpan {
  return {
    text,
    bounds: { x, y, width, height: 12 },
    direction: "ltr",
    fontName,
    fontSize,
    source: { page: 1 },
  };
}

function columnPage(rowMajor: boolean): ExtractedPage {
  const columns = [
    { x: 20, label: "ALPHA" },
    { x: 130, label: "BRAVO" },
    { x: 240, label: "CHARLIE" },
  ];
  const rows = Array.from({ length: 6 }, (_, index) => ({
    number: index + 1,
    y: 160 - index * 20,
  }));
  const spans = rowMajor
    ? rows.flatMap((row) =>
        columns.map((column) => span(`${column.label} ${row.number}`, column.x, row.y, 60)),
      )
    : columns.flatMap((column) =>
        rows.map((row) => span(`${column.label} ${row.number}`, column.x, row.y, 60)),
      );
  return { number: 1, width: 330, height: 220, rotate: 0, spans };
}

function columnMajorText(): string[] {
  return ["ALPHA", "BRAVO", "CHARLIE"].flatMap((label) =>
    Array.from({ length: 6 }, (_, index) => `${label} ${index + 1}`),
  );
}

function structuredTableRows(page: ExtractedPage): string[][] {
  const table = structurePage(page).tables[0];
  return table ? tableToRows(table) : [];
}
