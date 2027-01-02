# `@boxpdf/reader`

A streaming, memory-bounded PDF reader and structured-data extractor for
JavaScript.

## Defining contract

The reader parses and extracts content from large PDFs without buffering
the complete file. Explicit byte and object cache budgets govern memory use.

```text
peak parser-owned memory <= configured caches
  + active page window
  + compressed input and direct-read staging
  + largest permitted decoded object / selected-object buffers
  + measured parser and runtime overhead
```

Large Flate object streams are scanned incrementally and only the selected
object is materialized. `maxObjectStreamDecodedBytes` defaults to at least a 128 MiB
aggregate work budget per lookup, including replays and retries; it does not
allocate a buffer of that size. `maxDecodedStreamBytes` continues to govern
ordinary full-buffer decoding. Temporary-buffer counters do not include total
parsed-value or runtime memory. See [bounded object-stream extraction](docs/BOUNDED_OBJECT_STREAMS.md)
for the regression fixture, memory accounting and Worker checks.

Every input implements a random-access source:

```ts
interface PdfSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}
```

## Package boundaries

```text
@boxpdf/reader
├── source          random-access file, HTTP, Blob, and memory inputs
├── store           bounded sparse byte cache
├── syntax          PDF lexer, objects, xref, and page tree
├── content         graphics state, fonts, CMaps, and text operations
└── structure       optional reading order, paragraphs, lists, and tables

separate output packages
├── @boxpdf/html-writer  streaming visual or semantic HTML output
└── render               future Canvas, SVG, or bitmap rendering
```

The core result preserves positioned text and provenance. Semantic structure
is inferred separately and includes confidence and diagnostic reasons. A
future renderer will consume page operations without becoming a dependency of
text or table extraction.

## HTML writer

`@boxpdf/html-writer` streams PDF pages to HTML through an awaited write
callback. The default `visual` profile preserves display presentation; the
`semantic` profile turns page geometry into reflowable reading order, nested
sections, paragraphs, lists, cards, label/value groups, and tables. A bounded
document window joins tables continued across pages and removes repeated page
furniture without buffering the complete PDF. See `packages/html-writer`.

## Usage

Read a local file in Node:

```ts
import { openPdf } from "@boxpdf/reader";
import { fileSource } from "@boxpdf/reader/node";

const source = await fileSource("large.pdf");
const pdf = await openPdf(source, {
  chunkSize: 64 * 1024,
  maxBytes: 16 * 1024 * 1024,
  maxXrefCacheBytes: 16 * 1024 * 1024,
});

try {
  for await (const page of pdf.pages()) {
    console.log(page.number, page.spans);
  }
  console.log(pdf.stats);
} finally {
  pdf.close();
  await source.close();
}
```

HTTP sources prefer byte-range support. Servers that return a complete HTTP 200 response are also
supported: the reader keeps only the requested slice in memory and emits one transfer-efficiency
warning per source.

```ts
import { httpSource, openPdf } from "@boxpdf/reader";

const pdf = await openPdf(await httpSource("https://example.com/large.pdf"));
const firstPage = await pdf.getPage(0);
```

### Plain text and OCR

```ts
import { extractText } from "@boxpdf/reader/structure";

const text = await extractText(firstPage);
```

`extractText()` reconstructs spacing and line breaks in reading order,
including on rotated pages. Both `structurePage` and `extractText` retain the
logical order of right-to-left spans on the same baseline. Raw `page.spans`
use native PDF coordinates.
`page.rotate` records the page's clockwise display rotation separately.

On a scanned page, pass an async `ocr(image, page)` callback. The reader calls
it once per image in drawing order, waits for each result, then joins nonempty
strings with newlines. A page with any nonblank selectable text skips OCR,
even if only the header has text. An image-only page returns `""` by default.

The reader skips a grayscale image if expanding it to RGB would exceed
`maxDecodedStreamBytes`. Other page content, including selectable text,
remains available.

#### Choosing a recognizer

- **Start with [Guten OCR](https://github.com/gutenye/ocr)** for scans with
  multiple lines, angled labels or noisy backgrounds. Its PaddleOCR detector
  locates text regions before reading them. The Node package includes models
  via `@gutenye/ocr-models`. For browsers, use `@gutenye/ocr-browser` with
  browser image APIs in place of Sharp.
- **Use [Transformers.js](https://huggingface.co/docs/transformers.js/)** when
  you have a model for a particular kind of text. The example uses
  [TrOCR for printed lines](https://huggingface.co/microsoft/trocr-small-printed).
  Crop each line first if the scan contains several lines. The first run
  downloads the model and caches it for reuse.
- **Use [system OCR](https://www.npmjs.com/package/@napi-rs/system-ocr)** in a local
  Node script or Electron main process on macOS or Windows. `@napi-rs/system-ocr`
  calls the operating system's recognizer, so you can skip bundling a separate
  OCR model. Check that the host has the languages you need.

If you already use Tesseract.js, compare results on a few of your own scans.
Check names and numbers as well as the order of lines across columns.

For an upright scan in Node, install `@gutenye/ocr-node` and `sharp`. Reuse
one recognizer across pages. Sharp decodes JPEG bytes and converts raw RGB
pixels (including expanded 8-bit grayscale scans) to the RGBA input Guten expects.

```js
import { extractText } from "@boxpdf/reader/structure";
import Ocr from "@gutenye/ocr-node";
import sharp from "sharp";

const model = await Ocr.create();
const text = await extractText(firstPage, {
  async ocr({ data, format, width, height }) {
    const image = format === "jpeg"
      ? sharp(data)
      : sharp(data, { raw: { width, height, channels: 3 } });
    const rgba = await image.toColourspace("srgb").ensureAlpha().raw().toBuffer();
    const { texts } = await model.detect({ data: rgba, width, height });
    return texts.map((line) => line.text).join("\n");
  },
});
```

The [runnable Node example](examples/ocr.mjs) loads the selected engine on
the first image that needs OCR. It accounts for the PDF image placement
(`image.transform`) and display rotation (`page.rotate`). For scans split
into tiles or columns, render the page or assemble the regions in reading
order before recognition. Image drawing order can differ from reading order.

From a built checkout (`pnpm install`, then `pnpm build`), choose one pair
of commands. These packages are optional development dependencies for the example.

```sh
pnpm add -Dw sharp @gutenye/ocr-node@1.4.9
node examples/ocr.mjs guten scan.pdf

pnpm add -Dw sharp @huggingface/transformers@3
node examples/ocr.mjs trocr printed-line.pdf

pnpm add -Dw sharp @napi-rs/system-ocr
node examples/ocr.mjs native scan.pdf
```

### Browser requests to another origin

Configure the PDF host to allow your app's origin. For ranged reads, a request for
`Range: bytes=0-0` should return HTTP 206 and headers like these (replace the origin
and file size with your own):

```http
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Expose-Headers: Content-Range
Content-Range: bytes 0-0/123456
```

If you also expose a strong `ETag`, the reader sends `If-Range` on subsequent reads.
Allow `If-Range` in the host's CORS preflight response in that case.

To diagnose a browser failure, run this from your app's origin:

```js
const response = await fetch("https://files.example.com/large.pdf", {
  headers: { Range: "bytes=0-0" },
});
console.log(response.status, response.headers.get("Content-Range"));
await response.body?.cancel();
```

A `200` means the host ignored the range and sent the full file. With a `206`,
check the browser's Network panel if the logged header is `null`. If the header
appears there, the host sent it but did not expose it to JavaScript.

## v1 support

The v1 parser supports:

- classic cross-reference tables, cross-reference streams, and `/Prev` chains
- compressed object streams and linearized PDFs
- lazy page-tree lookup with inherited media boxes, rotation, and resources
- unfiltered, Flate, and ASCII-hex streams with decoded-size limits
- literal and hexadecimal strings, common text operators, graphics transforms,
  WinAnsi text, UTF-16 strings, Type 0 fonts, and common `ToUnicode` mappings
- Standard 14, explicit, embedded TrueType, and PFA/PFB Type 1 horizontal
  metrics
- embedded OpenType (`FontFile3` with `Subtype /OpenType`), using the existing
  TrueType repair or CFF conversion path without additional dependencies
- horizontal and vertical CID widths, vertical origins, `TJ` displacement, and
  top-to-bottom structure grouping
- bounded sparse byte caching with source-read and resident-byte telemetry
- a configurable packed-xref byte ceiling with resident-byte telemetry
- semantic HTML with heuristic reading-order and table inference based on repeated text alignment

Encrypted PDFs, damaged-file repair, inline images in content streams, uncommon
stream filters, Type1C/CFF width recovery, named CMap collections without a
`ToUnicode` map or usable embedded TrueType cmap, built-in OCR, and rendering are outside
the v1 support surface. Unsupported filters and configured resource limits fail
with explicit errors.

OpenType font assets preserve their outline tables and use PDF character mappings
for browser text. Embedded Encoding CMaps support `cidchar` and `cidrange` entries.
CID glyph remapping accepts at most 65,536 valid records per Encoding CMap,
including duplicates across blocks. Record storage grows on demand up to 768 KiB.
Larger maps fall back without publishing partial glyph mappings; text extraction
continues to use `ToUnicode`.
Malformed OpenType directories, CFF2 fonts, and font collections retain the existing
font fallback behavior.

## Compatibility oracle

PDF.js is the primary behavioral oracle for page geometry, decoded text, text
direction, and positioning. Tests compare normalized positioned characters and
allow different text-span boundaries. Poppler is an independent secondary
oracle for the HTML writer. Its corpus gate preserves exact geometry and
decoded-text agreement on every fixture known to agree across both engines.
The report records RTL and font-decoding differences between the engines.

The full corpus gate accepts all 118 supported, unencrypted fixtures (100%).
Of those, 115 match PDF.js and three named fixtures intentionally diverge where
the visual oracle confirms improved `.notdef`, rotated-origin, or UTF-16 behavior.
The two remaining fixtures in the fixed 120-file denominator are encrypted and
intentionally unsupported. This score covers page count,
dimensions, rotation, normalized decoded characters, and the first text origin
on unrotated pages. Focused geometry tests additionally compare span width,
height, font size, and transformed positions. Structure goldens cover reading
order, inferred word boundaries, table rows, and semantic HTML. The scoring limits and the
layout gap found after v0.1.1 are recorded in `docs/PARITY_PLAN.md`.

Memory tests extract from 10 MB and 1 GB virtual random-access PDFs with the
same 64 KiB byte-cache limit. They assert cache residency, maximum individual
source reads, total bytes fetched, process RSS, and ArrayBuffer growth.

## Memory comparison

`pnpm memory:compare` runs `@boxpdf/reader`, raw PDF.js, and unpdf in isolated
processes against the same logical PDF. The default comparison uses 10 MiB and
100 MiB inputs. PDF.js and unpdf receive complete `Uint8Array` inputs;
`@boxpdf/reader` receives a random-access source. PDF.js URL and range loading
are separate input modes and are outside this comparison.

One Node 24 run produced these measurements:

| Input | Engine | Peak RSS | RSS growth | ArrayBuffer growth | Source data read |
|---:|---|---:|---:|---:|---:|
| 10 MiB | `@boxpdf/reader` | 49.26 MiB | 3.64 MiB | 77.06 KiB | 140 KiB |
| 10 MiB | PDF.js | 130.13 MiB | 84.49 MiB | 10.15 MiB | entire input |
| 10 MiB | unpdf | 82.37 MiB | 36.74 MiB | 10.14 MiB | entire input |
| 100 MiB | `@boxpdf/reader` | 49.32 MiB | 3.64 MiB | 77.06 KiB | 140 KiB |
| 100 MiB | PDF.js | 220.09 MiB | 174.44 MiB | 100.15 MiB | entire input |
| 100 MiB | unpdf | 172.37 MiB | 126.75 MiB | 100.14 MiB | entire input |

Peak RSS includes the Node process baseline, which was about 46 MiB in this
run. RSS and allocator behavior vary by operating system and dependency
version. The benchmark script is the source of current measurements.

## Repository layout

- `src/source.ts`: public random-access source contract and portable sources
- `src/store/`: bounded sparse byte storage
- `src/syntax/`: PDF lexical and object parsing
- `src/content/`: page content and text interpretation
- `src/structure/`: reading-order and table inference
- `src/render/`: reserved boundary for an optional renderer adapter
- `test/unit/`: focused parser and API tests
- `test/fixtures/`: fixture integrity and golden extraction tests
- `test/oracle/`: differential PDF.js tests
- `test/memory/`: isolated-process memory-bound tests
- `fixtures/`: revision-pinned OSS corpus and provenance

## Development

```sh
pnpm install
pnpm fixtures:fetch
pnpm test:quick
pnpm test:oracle
pnpm test:memory
pnpm quality
```

### Semantic review tooling

The [semantic oracle review](docs/semantic-oracle-review.md) documents accepted
representations and strict checks. The [regression review set](docs/semantic-regression-review.md)
covers municipal documents and research papers, including column-to-single-flow
continuity. Run `pnpm semantic:report`; use `pnpm semantic:gate` to fail on evidence-backed focused checks.
Whole-document draft differences are advisory.
The review guide explains how to generate a full-document preview with current
and oracle Markdown side by side. These review gates remain opt-in while findings
are being triaged.
