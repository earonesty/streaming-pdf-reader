import { PdfError } from "../errors.js";
import type { FontDecoder } from "./encoding.js";

export interface UnicodeMap {
  mapping: Map<number, string>;
  codeBytes?: number | undefined;
  codeSpaceRanges: Array<{ width: number; start: number; end: number }>;
}

export function decodeUtf16Bytes(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    output += String.fromCharCode(((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0));
  }
  return output;
}

function completeBlocks(text: string, endMarker: string, pattern: RegExp) {
  const lastEnd = text.lastIndexOf(endMarker);
  // Skip trailing input that cannot contain a complete block.
  return (lastEnd < 0 ? "" : text.slice(0, lastEnd + endMarker.length)).matchAll(pattern);
}

function stripCMapComments(bytes: Uint8Array): Uint8Array {
  const percent = 0x25;
  const openParen = 0x28;
  const closeParen = 0x29;
  const backslash = 0x5c;
  const carriageReturn = 0x0d;
  const lineFeed = 0x0a;
  if (!bytes.includes(percent)) return bytes;

  let output: Uint8Array | undefined;
  let outputLength = 0;
  let segmentStart = 0;
  let literalDepth = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (literalDepth > 0 && byte === backslash) {
      index += 1;
    } else if (byte === openParen) {
      literalDepth += 1;
    } else if (byte === closeParen && literalDepth > 0) {
      literalDepth -= 1;
    } else if (byte === percent && literalDepth === 0) {
      output ??= new Uint8Array(bytes.length);
      output.set(bytes.subarray(segmentStart, index), outputLength);
      outputLength += index - segmentStart;
      do {
        index += 1;
      } while (
        index < bytes.length &&
        bytes[index] !== carriageReturn &&
        bytes[index] !== lineFeed
      );
      segmentStart = index;
    }
  }
  if (output === undefined) return bytes;
  output.set(bytes.subarray(segmentStart), outputLength);
  return output.subarray(0, outputLength + bytes.length - segmentStart);
}

export function parseToUnicode(bytes: Uint8Array): UnicodeMap {
  const text = new TextDecoder("latin1").decode(stripCMapComments(bytes));
  const mapping = new Map<number, string>();
  const sourceWidths: number[] = [];
  const codeSpaceRanges: UnicodeMap["codeSpaceRanges"] = [];
  let expansionsRemaining = 65536;
  for (const block of completeBlocks(
    text,
    "endcodespacerange",
    /begincodespacerange([\s\S]*?)endcodespacerange/g,
  )) {
    for (const match of (block[1] ?? "").matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi)) {
      const startHex = match[1];
      const endHex = match[2];
      if (startHex === undefined || endHex === undefined || startHex.length !== endHex.length) {
        continue;
      }
      codeSpaceRanges.push({
        width: Math.ceil(startHex.length / 2),
        start: Number.parseInt(startHex, 16),
        end: Number.parseInt(endHex, 16),
      });
    }
  }
  for (const block of completeBlocks(text, "endbfchar", /beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const match of (block[1] ?? "").matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi)) {
      const source = match[1];
      const destination = match[2];
      if (source !== undefined && destination !== undefined) {
        sourceWidths.push(Math.ceil(source.length / 2));
        mapping.set(Number.parseInt(source, 16), decodeUtf16Hex(destination));
      }
    }
  }
  for (const block of completeBlocks(text, "endbfrange", /beginbfrange([\s\S]*?)endbfrange/g)) {
    // Consume each complete declaration once; scalar triples inside an array
    // are destination values, not independent ranges or extra expansion work.
    // Match leading array whitespace once and let each entry own its trailing whitespace.
    for (const match of (block[1] ?? "").matchAll(
      /<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(?:<([0-9a-f]+)>|\[\s*((?:<[0-9a-f]+>\s*)+)\])/gi,
    )) {
      const startHex = match[1];
      const endHex = match[2];
      if (startHex === undefined || endHex === undefined) continue;
      const start = Number.parseInt(startHex, 16);
      const end = Number.parseInt(endHex, 16);
      if (!validUnicodeRange(start, end)) continue;
      const length = end - start + 1;
      if (length > expansionsRemaining) {
        throw new PdfError(
          "RESOURCE_LIMIT",
          "ToUnicode ranges exceed the 65536-code cumulative expansion limit",
        );
      }
      expansionsRemaining -= length;
      sourceWidths.push(Math.ceil(startHex.length / 2));
      const scalar = match[3];
      const destinations = (match[4] ?? "").matchAll(/<([0-9a-f]+)>/gi);
      for (let code = start; code <= end; code += 1) {
        const destination =
          scalar === undefined
            ? destinations.next().value?.[1]
            : incrementHex(scalar, code - start);
        if (destination !== undefined) mapping.set(code, decodeUtf16Hex(destination));
      }
    }
  }
  const widths = new Set(sourceWidths);
  return {
    mapping,
    codeBytes: widths.size === 1 ? sourceWidths[0] : undefined,
    codeSpaceRanges,
  };
}

export function decodeWithMap(
  bytes: Uint8Array,
  unicodeMap: UnicodeMap,
  defaultCodeBytes: number,
  fallback: FontDecoder,
): string {
  let output = "";
  for (let index = 0; index < bytes.length; ) {
    const codeBytes =
      unicodeMap.codeBytes ??
      codeWidthAt(bytes, index, unicodeMap.codeSpaceRanges) ??
      defaultCodeBytes;
    let code = 0;
    for (let byte = 0; byte < codeBytes; byte += 1) code = code * 256 + (bytes[index + byte] ?? 0);
    output +=
      unicodeMap.mapping.get(code) ??
      (codeBytes === 1
        ? fallback.decode(bytes.subarray(index, index + 1))
        : String.fromCodePoint(code));
    index += codeBytes;
  }
  return output;
}

function codeWidthAt(
  bytes: Uint8Array,
  index: number,
  ranges: UnicodeMap["codeSpaceRanges"],
): number | undefined {
  for (const range of ranges) {
    if (index + range.width > bytes.length) continue;
    let code = 0;
    for (let offset = 0; offset < range.width; offset += 1) {
      code = code * 256 + (bytes[index + offset] ?? 0);
    }
    if (code >= range.start && code <= range.end) return range.width;
  }
  return undefined;
}

function incrementHex(hex: string, amount: number): string {
  return (BigInt(`0x${hex}`) + BigInt(amount)).toString(16).padStart(hex.length, "0");
}

function decodeUtf16Hex(hex: string): string {
  const units = hex.match(/.{4}/g)?.map((unit) => Number.parseInt(unit, 16)) ?? [];
  return normalizeTextCompatibility(String.fromCharCode(...units));
}

export function normalizeTextCompatibility(text: string): string {
  return [...text]
    .map((character) => (isPdfControlCharacter(character) ? " " : character))
    .join("")
    .replaceAll("ﬀ", "ff")
    .replaceAll("ﬁ", "fi")
    .replaceAll("ﬂ", "fl")
    .replaceAll("ﬃ", "ffi")
    .replaceAll("ﬄ", "ffl")
    .replaceAll("ﳋ", "لخ");
}

function isPdfControlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 0 && code <= 8) ||
    code === 11 ||
    code === 12 ||
    (code >= 14 && code <= 31) ||
    code === 127
  );
}

// A malformed font must not expand billions of codes or increment an unsafe integer forever.
function validUnicodeRange(start: number, end: number): boolean {
  const length = end - start + 1;
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    length <= 65536
  );
}
