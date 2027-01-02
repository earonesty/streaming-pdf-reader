// Run from a built reader checkout. Install only the engine you select.
import { openPdf } from "@boxpdf/reader";
import { fileSource } from "@boxpdf/reader/node";
import { extractText } from "@boxpdf/reader/structure";
import sharp from "sharp";

const [engine, path] = process.argv.slice(2);
if (!path || !["guten", "native", "trocr"].includes(engine)) {
  throw new Error("Usage: node examples/ocr.mjs <guten|native|trocr> input.pdf");
}

async function createRecognizer() {
  if (engine === "guten") {
    const { default: Ocr } = await import("@gutenye/ocr-node");
    const model = await Ocr.create();
    return {
      async read(image) {
        const { data, info } = await image
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const { texts } = await model.detect({ data, width: info.width, height: info.height });
        return texts.map((line) => line.text).join("\n");
      },
    };
  }
  if (engine === "native") {
    const { recognize } = await import("@napi-rs/system-ocr");
    return {
      async read(image) {
        const result = await recognize(await image.png().toBuffer());
        return result.text;
      },
    };
  }

  // TrOCR expects a single printed line per image.
  const { pipeline, RawImage } = await import("@huggingface/transformers");
  const model = await pipeline("image-to-text", "Xenova/trocr-small-printed", { dtype: "q8" });
  return {
    async read(image) {
      const { data, info } = await image.removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const [result] = await model(new RawImage(data, info.width, info.height, 3));
      return result.generated_text;
    },
    dispose: () => model.dispose(),
  };
}

let recognizer;
async function ocr({ data, format, width, height, transform }, page) {
  recognizer ??= await createRecognizer();
  const image =
    format === "jpeg" ? sharp(data) : sharp(data, { raw: { width, height, channels: 3 } });
  // PDF placement is counterclockwise, while display rotation is clockwise.
  const [a, b, c, d] = transform;
  // A reflection reverses handedness. Flip the scan vertically before turning its x axis.
  if (a * d - b * c < 0) image.flip();
  const angle = page.rotate - (Math.atan2(b, a) * 180) / Math.PI;
  return recognizer.read(image.rotate(angle, { background: "white" }).toColourspace("srgb"));
}

const source = await fileSource(path);
try {
  const pdf = await openPdf(source);
  try {
    for await (const page of pdf.pages()) {
      console.log(await extractText(page, { ocr }));
    }
  } finally {
    pdf.close();
  }
} finally {
  await source.close();
  await recognizer?.dispose?.();
}
