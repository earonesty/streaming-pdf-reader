import { describe, expect, it } from "vitest";
import { memorySource, openPdf } from "../../src/index.js";
import { imageFixtures, syntheticImagePdf } from "../helpers/synthetic-images.js";

describe("synthetic raster image extraction", () => {
  it("preserves an oversized placement instead of fitting it to the page", async () => {
    const reader = await openPdf(
      memorySource(
        syntheticImagePdf({
          id: "oversized",
          content: "q 220 0 0 176 -10 -8 cm /Im Do Q",
        }),
      ),
    );
    try {
      const page = await reader.getPage(0);
      expect([page.width, page.height]).toEqual([200, 160]);
      expect(page.images).toHaveLength(1);
      expect(page.images?.[0]?.transform).toEqual([220, 0, 0, 176, -10, -8]);
    } finally {
      reader.close();
    }
  });

  it("normalizes the CropBox origin without rescaling the image", async () => {
    const reader = await openPdf(
      memorySource(
        syntheticImagePdf({
          id: "crop",
          pageEntries: "/CropBox [20 30 180 130]",
        }),
      ),
    );
    try {
      const page = await reader.getPage(0);
      expect([page.width, page.height]).toEqual([160, 100]);
      expect(page.images?.[0]?.transform).toEqual([200, 0, 0, 160, -20, -30]);
    } finally {
      reader.close();
    }
  });

  it("retains explicit clipping separately from image placement", async () => {
    const reader = await openPdf(
      memorySource(
        syntheticImagePdf({
          id: "clip",
          content: "q 30 20 140 110 re W n 220 0 0 176 -10 -8 cm /Im Do Q",
        }),
      ),
    );
    try {
      const page = await reader.getPage(0);
      expect(page.images?.[0]?.transform).toEqual([220, 0, 0, 176, -10, -8]);
      expect(page.images?.[0]?.clips).toEqual([{ d: "M30 20L170 20L170 130L30 130Z" }]);
    } finally {
      reader.close();
    }
  });

  it("honors inverted grayscale samples", async () => {
    const pdf = syntheticImagePdf({
      id: "inverted-gray",
      content: "/Im Do",
      colorSpace: "/DeviceGray",
      pixels: Uint8Array.of(0, 80, 160, 240),
      imageEntries: "/Decode [1 0]",
    });
    const reader = await openPdf(memorySource(pdf));
    try {
      const image = (await reader.getPage(0)).images?.[0];
      expect(image?.data).toEqual(
        Uint8Array.of(255, 255, 255, 175, 175, 175, 95, 95, 95, 15, 15, 15),
      );
    } finally {
      reader.close();
    }
  });

  it("keeps the soft mask distinct from indirect scan parameters", () => {
    const pdf = syntheticImagePdf({
      id: "masked-predictor",
      mask: true,
      decodeParameters: "<< /Predictor 1 >>",
      imageEntries: "/DecodeParms 6 0 R",
    });
    expect(Buffer.from(pdf).includes("/SMask 7 0 R")).toBe(true);
  });

  it.each(["/DecodeParms 6 0 R", "/DecodeParms [6 0 R]"])(
    "resolves grayscale parameters for %s alongside selectable text",
    async (imageEntries) => {
      const pdf = syntheticImagePdf({
        id: "indirect-gray",
        colorSpace: "/DeviceGray",
        pixels: Uint8Array.of(10, 20, 30, 40),
        content: "/Im Do BT (Label) Tj ET",
        imageEntries,
        decodeParameters: "<< /Predictor 2 /Columns 2 /Colors 1 /BitsPerComponent 8 >>",
      });
      const reader = await openPdf(memorySource(pdf));
      try {
        const page = await reader.getPage(0);
        expect(page.spans[0]?.text).toBe("Label");
        expect(page.images?.[0]?.data).toEqual(
          Uint8Array.of(10, 10, 10, 30, 30, 30, 30, 30, 30, 70, 70, 70),
        );
      } finally {
        reader.close();
      }
    },
  );

  it("skips a broken grayscale stream but retains its page text", async () => {
    const pdf = syntheticImagePdf({
      id: "broken-gray",
      colorSpace: "/DeviceGray",
      compressedBytes: Uint8Array.of(1, 2, 3),
      content: "/Im Do BT (Label) Tj ET",
    });
    const reader = await openPdf(memorySource(pdf));
    try {
      const page = await reader.getPage(0);
      expect(page.spans[0]?.text).toBe("Label");
      expect(page.images ?? []).toHaveLength(0);
    } finally {
      reader.close();
    }
  });

  it("keeps selectable text when an 8-bit scan would exceed the RGB budget", async () => {
    const pdf = syntheticImagePdf({
      id: "bounded-gray",
      width: 8,
      height: 8,
      colorSpace: "/DeviceGray",
      pixels: new Uint8Array(64),
      content: "/Im Do BT (Label) Tj ET",
    });
    const reader = await openPdf(memorySource(pdf), { maxDecodedStreamBytes: 100 });
    try {
      const page = await reader.getPage(0);
      expect(page.images ?? []).toHaveLength(0);
      expect(page.spans.map((part) => part.text)).toEqual(["Label"]);
    } finally {
      reader.close();
    }
  });

  for (const id of ["gray-1bit", "cmyk", "indexed"]) {
    it.fails(`known gap: ${id} should yield an image`, async () => {
      const fixture = imageFixtures.find((fixture) => fixture.id === id);
      if (!fixture) throw new Error(`Missing fixture ${id}`);
      const reader = await openPdf(memorySource(syntheticImagePdf(fixture)));
      try {
        const page = await reader.getPage(0);
        expect(page.images).toHaveLength(1);
      } finally {
        reader.close();
      }
    });
  }
});
