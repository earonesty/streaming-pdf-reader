import type { PdfObjectReader } from "../syntax/document.js";
import { isName, type PdfValue } from "../syntax/values.js";
import type { RasterImage } from "../types.js";

export async function rasterPixels(
  reader: PdfObjectReader,
  stream: Extract<Awaited<ReturnType<PdfObjectReader["resolve"]>>, { type: "stream" }>,
  width: number,
  height: number,
): Promise<Pick<RasterImage, "format" | "data"> | undefined> {
  const filter = stream.dict.get("Filter");
  const jpeg = await jpegBytes(reader, stream, filter);
  if (jpeg) return { format: "jpeg", data: jpeg };
  const colorSpace = stream.dict.get("ColorSpace");
  const gray = isName(colorSpace, "DeviceGray");
  if ((!gray && !isName(colorSpace, "DeviceRGB")) || !supportedRasterFilters(filter)) {
    return undefined;
  }
  const rgbSize = width * height * 3;
  if (gray && rgbSize > reader.limits.maxDecodedStreamBytes) {
    throw new Error("expanded grayscale image exceeds configured decoded stream byte limit");
  }
  const samples = await reader.decodeStream(stream);
  if (samples.length !== (gray ? width * height : rgbSize)) return undefined;
  let data = samples;
  if (gray) {
    const decode = stream.dict.get("Decode");
    const [low, high] = Array.isArray(decode) ? decode : [0, 1];
    if (typeof low !== "number" || typeof high !== "number") return undefined;
    data = new Uint8Array(rgbSize);
    let offset = 0;
    for (const sample of samples) {
      const value = Math.round(255 * low + sample * (high - low));
      data.fill(Math.max(0, Math.min(255, value)), offset, offset + 3);
      offset += 3;
    }
  }
  return { format: "rgb", data };
}

async function jpegBytes(
  reader: PdfObjectReader,
  stream: Extract<Awaited<ReturnType<PdfObjectReader["resolve"]>>, { type: "stream" }>,
  filter: PdfValue | undefined,
): Promise<Uint8Array | undefined> {
  const filters = Array.isArray(filter) ? filter : filter === undefined ? [] : [filter];
  const terminal = filters.at(-1);
  if (!isName(terminal) || !["DCTDecode", "DCT"].includes(terminal.value)) return undefined;
  const prefix = filters.slice(0, -1);
  if (!supportedRasterFilters(prefix)) return undefined;
  if (prefix.length === 0) return stream.bytes;
  const dict = new Map(stream.dict);
  dict.set("Filter", prefix);
  const parameters = stream.dict.get("DecodeParms") ?? stream.dict.get("DP");
  if (Array.isArray(parameters)) dict.set("DecodeParms", parameters.slice(0, -1));
  return reader.decodeStream({ ...stream, dict });
}

function supportedRasterFilters(value: PdfValue | undefined): boolean {
  if (value === undefined) return true;
  const filters = Array.isArray(value) ? value : [value];
  return filters.every(
    (filter) =>
      isName(filter) &&
      ["FlateDecode", "Fl", "LZWDecode", "LZW", "ASCIIHexDecode", "AHx"].includes(filter.value),
  );
}
