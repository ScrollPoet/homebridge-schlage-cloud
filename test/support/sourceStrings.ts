/**
 * The text a TypeScript source file can print: its string and template
 * literals, without comments. A template is a list of fixed chunks with a
 * hole between each two for the value filled in at run time. Literals joined
 * with `+` count as one.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Chunks = readonly string[];

interface Literal {
  chunks: string[];
  start: number;
  end: number;
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r" };

function scan(src: string, from: number, until: "" | "}", out: Literal[]): number {
  let i = from;
  let depth = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (until === "}" && c === "}" && depth === 0) return i;
    if (src.startsWith("//", i)) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (src.startsWith("/*", i)) {
      i = src.indexOf("*/", i) + 2;
    } else if (c === "/" && /(?:[(,=:[!&|?{};]|\breturn)\s*$/.test(src.slice(Math.max(0, i - 20), i))) {
      // A regular expression literal: skip it, minding classes and escapes.
      let inClass = false;
      for (i++; src[i] !== "/" || inClass; i++) {
        if (src[i] === "\\") i++;
        else if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
      }
      i++;
    } else if (c === '"' || c === "'" || c === "`") {
      const lit: Literal = { chunks: [""], start: i, end: i };
      out.push(lit);
      for (i++; src[i] !== c; i++) {
        if (i >= src.length) throw new Error("unterminated literal");
        if (src[i] === "\\") {
          i++;
          lit.chunks[lit.chunks.length - 1] += ESCAPES[src[i]!] ?? src[i]!;
        } else if (c === "`" && src.startsWith("${", i)) {
          i = scan(src, i + 2, "}", out);
          lit.chunks.push("");
        } else {
          lit.chunks[lit.chunks.length - 1] += src[i]!;
        }
      }
      i++;
      lit.end = i;
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      i++;
    }
  }
  return i;
}

export function sourceStrings(src: string): Chunks[] {
  const found: Literal[] = [];
  scan(src, 0, "", found);
  const out: Literal[] = [];
  for (const lit of found) {
    const prev = out.at(-1);
    if (prev !== undefined && lit.start >= prev.end && /^\s*\+\s*$/.test(src.slice(prev.end, lit.start))) {
      const [first, ...rest] = lit.chunks;
      prev.chunks[prev.chunks.length - 1] += first!;
      prev.chunks.push(...rest);
      prev.end = lit.end;
    } else {
      out.push({ ...lit, chunks: [...lit.chunks] });
    }
  }
  return out.map((l) => l.chunks);
}

/** Every string in the `.ts` files under `dir`. */
export function stringsUnder(dir: string): Chunks[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .flatMap((f) => sourceStrings(readFileSync(join(dir, f), "utf8")));
}

/**
 * Whether `quote` is an excerpt of something these strings can print. A hole
 * takes one word (a value filled in at run time), or text that is itself a
 * whole string from the source (a message built from other messages). Such a
 * string needs wording of its own: `${a} ${b}` alone would match anything.
 */
export function canPrint(quote: string, strings: readonly Chunks[]): boolean {
  const worded = strings.filter((c) => c.some((chunk) => chunk.trim().length >= MIN_FIXED));
  const fills = (text: string, depth: number): boolean =>
    /^\S{0,32}$/.test(text) || (depth < 4 && worded.some((c) => whole(text, c, 0, depth + 1)));

  /** `text` is chunks[k..] printed in full. */
  const whole = (text: string, chunks: Chunks, k: number, depth: number): boolean => {
    const chunk = chunks[k]!;
    if (!text.startsWith(chunk)) return false;
    return k === chunks.length - 1 ? text === chunk : afterHole(text.slice(chunk.length), chunks, k + 1, depth, false);
  };

  /** `text` starts in the hole before chunks[k]. With `excerpt`, it may stop anywhere in a chunk or at a hole. */
  const afterHole = (text: string, chunks: Chunks, k: number, depth: number, excerpt: boolean): boolean => {
    if (excerpt && fills(text, depth)) return true;
    const chunk = chunks[k]!;
    const last = k === chunks.length - 1;
    if (last && !excerpt) return text.endsWith(chunk) && fills(text.slice(0, text.length - chunk.length), depth);
    for (let at = text.indexOf(chunk); at >= 0 && at <= text.length; at = chunk === "" && at >= text.length ? -1 : text.indexOf(chunk, at + 1)) {
      if (!fills(text.slice(0, at), depth)) continue;
      const rest = text.slice(at + chunk.length);
      if (rest === "" && (excerpt || last)) return true;
      if (!last && afterHole(rest, chunks, k + 1, depth, excerpt)) return true;
    }
    if (!excerpt) return false;
    // The excerpt ends inside this chunk ("… within 30 s").
    for (let n = Math.min(chunk.length, text.length); n > 0; n--) {
      if (text.endsWith(chunk.slice(0, n)) && fills(text.slice(0, text.length - n), depth)) return true;
    }
    return false;
  };

  return strings.some((chunks) =>
    chunks.some((chunk, k) => {
      if (chunk.includes(quote)) return true;
      if (k === chunks.length - 1) return false;
      // The excerpt starts inside this chunk and runs into the next hole.
      for (let n = Math.min(chunk.length, quote.length); n >= MIN_FIXED; n--) {
        if (quote.startsWith(chunk.slice(chunk.length - n)) && afterHole(quote.slice(n), chunks, k + 1, 0, true)) return true;
      }
      return false;
    }));
}

/** An excerpt must begin with at least this much fixed text: less proves nothing about where it comes from. */
const MIN_FIXED = 8;
