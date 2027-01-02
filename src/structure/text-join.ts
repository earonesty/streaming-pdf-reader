import type { TextSpan } from "../types.js";

export function horizontalGap(previous: TextSpan, current: TextSpan): number {
  // Mixed lines use geometric order even within an RTL run.
  if (
    previous.bounds.x > current.bounds.x &&
    previous.direction === "rtl" &&
    current.direction === "rtl"
  ) {
    return previous.bounds.x - (current.bounds.x + current.bounds.width);
  }
  return current.bounds.x - (previous.bounds.x + previous.bounds.width);
}

export function joinWrappedText(previous: string, next: string): string {
  if (/\S[-‐‑]$/u.test(previous)) {
    const terminal = /([^\s]+)[-‐‑]$/u.exec(previous)?.[1] ?? "";
    const lexicalHyphen = /[-‐‑\d]/u.test(terminal);
    return lexicalHyphen
      ? `${previous}${next.trimStart()}`
      : `${previous.slice(0, -1)}${next.trimStart()}`;
  }
  return `${previous.trimEnd()} ${next.trimStart()}`;
}

/** Retain the older paragraph-only repair for visually hard-broken long tokens. */
export function joinText(previous: string, next: string): string {
  if (
    !/\S[-‐‑]$/u.test(previous) &&
    /\S{20,}$/u.test(previous) &&
    /^[a-z]{1,4}[.,;:]?$/u.test(next.trim())
  )
    return `${previous}${next.trim()}`;
  return joinWrappedText(previous, next);
}
