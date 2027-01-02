import type { TextSpan } from "../types.js";

export function reorderBidiLines(spans: TextSpan[]): TextSpan[] {
  const output: TextSpan[] = [];
  for (let start = 0; start < spans.length; ) {
    let end = start + 1;
    const y = (spans[start] as TextSpan).bounds.y;
    while (end < spans.length && Math.abs((spans[end] as TextSpan).bounds.y - y) <= 0.25) end += 1;
    const line = spans.slice(start, end);
    const text = line.map((span) => span.text).join("");
    const rtlCount = [...text].filter(isRtlCharacter).length;
    const strongCount = [...text].filter(
      (character) => isRtlCharacter(character) || /[A-Za-z]/.test(character),
    ).length;
    if (rtlCount > 0 && rtlCount * 2 >= strongCount) {
      const left = Math.min(...line.map((span) => span.bounds.x));
      const preserveChunkOrder =
        /[\u0600-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u.test(text) && !/[\u0590-\u05FF]/u.test(text);
      const chunks = preserveChunkOrder ? line : line.reverse();
      const reordered = chunks.map((span) => ({
        ...span,
        text: [...span.text].some(isRtlCharacter) ? [...span.text].reverse().join("") : span.text,
        bounds: { ...span.bounds },
        direction: "rtl" as const,
      }));
      const mixedText = reorderMixedRtlCitation(reordered.map((span) => span.text).join(""));
      if (mixedText !== undefined) {
        const first = reordered[0] as TextSpan;
        // Citation normalization collapses the line. Retain a URI only when
        // every source chunk has the same owner; never spread a partial link.
        const href =
          new Set(reordered.map((span) => span.href)).size === 1 ? first.href : undefined;
        output.push({ ...first, href, text: mixedText, bounds: { ...first.bounds, x: left } });
        start = end;
        continue;
      }
      if (!preserveChunkOrder) restoreLtrRuns(reordered);
      const first = reordered[0] as TextSpan;
      const wordInset =
        /\s/u.test(text) && /[\u0590-\u05FF]/u.test(text) ? first.fontSize * 0.035 : 0;
      if (first.bounds.x !== left + wordInset) {
        first.originalX = first.bounds.x;
      }
      first.bounds.x = left + wordInset;
      output.push(...reordered);
    } else {
      output.push(...line);
    }
    start = end;
  }
  return output;
}

// Reversing a visual Hebrew line also reversed its embedded left-to-right words.
// Restore whole spans so links, font information and source coordinates travel with them.
function restoreLtrRuns(spans: TextSpan[]): void {
  let start = 0;
  let hasWord = false;
  for (let i = 0; i <= spans.length; i++) {
    const span = spans[i];
    if (span && ![...span.text].some(isRtlCharacter)) {
      hasWord ||= /[\p{L}\p{N}]/u.test(span.text);
      continue;
    }
    // Keep punctuation with its word, leaving purely neutral separators untouched.
    if (hasWord && i - start > 1) {
      const run = spans.slice(start, i).reverse();
      for (const [offset, part] of run.entries()) spans[start + offset] = part;
    }
    start = i + 1;
    hasWord = false;
  }
}

export function reorderMixedRtlCitation(text: string): string | undefined {
  const match =
    /^\)\s*([\u0590-\u05FF][\u0590-\u05FF\s]*?)(\d+)\(([\u0590-\u05FF]+)\(\)(\d+)([\u0590-\u05FF][\u0590-\u05FF\s]*)$/u.exec(
      text,
    );
  if (!match) return undefined;
  const [, following, visualRight, label, visualLeft, preceding] = match;
  return `${preceding ?? ""}${visualLeft ?? ""}(${label ?? ""})(${visualRight ?? ""}) ${following ?? ""}`;
}

function isRtlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 0x0590 && code <= 0x08ff) ||
    (code >= 0xfb1d && code <= 0xfdff) ||
    (code >= 0xfe70 && code <= 0xfeff)
  );
}
