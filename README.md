# agent-trace

Open a trace export in your browser and read it as an interactive waterfall: spans indented by
parent-child depth, coloured by service, with critical path highlighting, self time vs total time,
per-service rollups and orphaned-span detection.

**Everything happens in the tab.** Parsing, layout, critical path analysis and image export all run
as local JavaScript. There is no backend, no telemetry, no analytics, and no upload — there is
nothing to upload *to*. You can disconnect the machine from the network and it still works. That
matters, because trace exports routinely contain customer identifiers, SQL text, URLs and internal
hostnames that should not be pasted into someone else's website.

Further reading: if the concepts here are new, the site
[distributed-tracing.com](https://www.distributed-tracing.com/) explains
[span lifecycle and parent-child relationships](https://www.distributed-tracing.com/distributed-tracing-fundamentals-architecture/span-lifecycle-and-parent-child-relationships/)
and
[critical path analysis](https://www.distributed-tracing.com/trace-debugging-and-signal-correlation/finding-latency-bottlenecks-with-critical-path-analysis/)
in more depth. The viewer also carries short in-app explanations with links to the matching article.

---

## Contents

- [Why this exists](#why-this-exists)
- [Requirements and setup](#requirements-and-setup)
- [Running the viewer](#running-the-viewer)
- [Supported input formats](#supported-input-formats)
- [Using the viewer](#using-the-viewer)
  - [Loading a trace](#loading-a-trace)
  - [The waterfall](#the-waterfall)
  - [Critical path](#critical-path)
  - [Filtering and search](#filtering-and-search)
  - [Span detail panel](#span-detail-panel)
  - [Statistics](#statistics)
  - [Zoom, pan and the minimap](#zoom-pan-and-the-minimap)
  - [Exporting](#exporting)
  - [Keyboard shortcuts](#keyboard-shortcuts)
  - [Theme](#theme)
- [Terminal summary tool](#terminal-summary-tool)
- [Demo traces](#demo-traces)
- [How it works](#how-it-works)
- [Project layout](#project-layout)
- [Tests](#tests)
- [Limitations and known trade-offs](#limitations-and-known-trade-offs)
- [Further reading](#further-reading)
- [License](#license)

---

## Why this exists

Trace UIs are attached to trace backends. That is fine until you have a trace export and no backend:
a JSON blob attached to a bug report, the output of the OpenTelemetry Collector's `file` exporter, a
fixture from an integration test, a trace pulled from a customer's cluster that you are not allowed
to load into your own Jaeger.

The usual workarounds are unappealing — spin up a throwaway Jaeger, or paste the file into a public
web tool. This viewer is the third option: a static page that reads the file locally and gives you
the analysis that matters (critical path, self time, service hops, orphans) without asking where the
data came from.

It also deliberately keeps the things trace UIs tend to drop: the raw span JSON is one click away for
every row, and orphaned spans are shown rather than silently discarded.

## Requirements and setup

| Purpose | Requirement |
| --- | --- |
| Running the viewer | A current browser (Chrome/Edge 111+, Firefox 113+, Safari 16.4+). Nothing else. |
| Running the tests | Node.js 20 or newer. |
| `python3 -m http.server` | Python 3, if you prefer serving over HTTP (recommended). |

There are **no third-party dependencies** — not for the app, not for the tests. `package.json` lists
no `dependencies` and no `devDependencies`, so there is nothing to install. This project is not
published to npm; clone it and run it from source:

```bash
git clone https://github.com/distributed-tracing-request-correlation/trace-waterfall-viewer.git
cd trace-waterfall-viewer
```

The browser features used are `<script type="module">`, CSS custom properties, `:has()`,
`color-mix()`, pointer events and `canvas`. The `:has()` and `color-mix()` uses are cosmetic; the
viewer remains usable in slightly older browsers, just less polished.

## Running the viewer

**Recommended — serve it locally:**

```bash
python3 -m http.server 8000
# then open http://localhost:8000/
```

or, equivalently, `npm run serve`. Any static file server works (`npx serve`, `caddy file-server`,
nginx, …). Serving over HTTP gives you a proper origin, so `localStorage` (used only to remember your
theme choice) and the async clipboard API behave normally.

**Also supported — open the file directly:**

```bash
xdg-open index.html      # Linux
open index.html          # macOS
```

`file://` works in current Chrome, Firefox and Safari because every module is loaded through a
relative path and the demo traces are compiled into `demo/embedded.js` rather than fetched. Two
caveats on `file://`: some browsers refuse `localStorage`, so the theme override resets on reload
(the code catches that and carries on), and the clipboard falls back to a hidden-textarea copy.

Deploying it somewhere internal is fine too — it is a static directory. Copy `index.html`, `src/`,
`styles/` and `demo/` to any web root.

## Supported input formats

The format is detected from the JSON structure, never from the file name or extension.

| Format | Shape | Notes |
| --- | --- | --- |
| **OTLP/JSON** | `{"resourceSpans":[{"resource":…,"scopeSpans":[{"spans":[…]}]}]}` | The `ExportTraceServiceRequest` message. Trace/span ids may be hex *or* base64 (proto3 JSON); both are decoded. `kind` and `status.code` may be numeric or the `SPAN_KIND_SERVER` / `STATUS_CODE_ERROR` string form. The legacy `instrumentationLibrarySpans` key is accepted. |
| **OTLP NDJSON** | one `ExportTraceServiceRequest` per line | What the OpenTelemetry Collector `file` exporter writes. Every line is parsed and the spans are concatenated, so a trace split across many batches reassembles. |
| **Jaeger JSON** | `{"data":[{"traceID":…,"spans":[…],"processes":{…}}]}` | The Jaeger query API response and the "Download JSON" output from the Jaeger UI. Timestamps in microseconds. `references[refType=CHILD_OF]` becomes the parent; `FOLLOWS_FROM` becomes a span link. A bare trace object (no `data` wrapper) also works. |
| **Zipkin JSON v2** | `[{"traceId":…,"id":…,"localEndpoint":{…}}]` | Also accepts the list-of-lists form returned by `/api/v2/traces`. Shared client/server spans (same id reported twice) are nested rather than merged — see [How it works](#how-it-works). |

Anything else is rejected with an explicit message rather than a blank screen.

Claude Code and Codex OTLP **JSON** exports can be opened or dropped here just like any other
OTLP/JSON trace; the viewer detects the format from its structure. This is JSON export support, not
OTLP protobuf transport. For JSONL sessions, timestamp precision differs: Claude can group several
tool calls in one assistant record, so those calls necessarily share that record's start time. Codex
emits individual function-call records with per-call timestamps. The viewer preserves available
timestamps rather than inventing staggered starts.

Errors are derived per format: OTLP uses `status.code`; Jaeger and Zipkin have no status field, so
the viewer applies the same heuristics their own UIs do — an `error` tag, `otel.status_code=ERROR`,
an HTTP status ≥ 500, or a non-zero gRPC status code.

## Using the viewer

### Loading a trace

Four ways in, all equivalent:

- **Drag and drop** a file anywhere on the page.
- **Open file** in the header opens a normal file picker.
- **Paste JSON** into the textarea on the welcome screen and press *Render this trace*.
- **Pick a demo trace** — three bundled samples, described [below](#demo-traces).

The welcome screen reappears via *Paste / demo* in the header. Loading a new trace replaces the
current one; filters, zoom and collapse state reset.

If parsing fails you get a toast with the reason — an unrecognised structure, a syntax error with a
line number for NDJSON input, or "no spans found" for a well-formed but empty export.

### The waterfall

Each row is one span:

- **Indentation** is tree depth. The caret toggles a subtree.
- **The coloured dot and bar** identify the service. Colours are derived from a hash of the service
  name, so a service keeps its colour between reloads and in exported images.
- **Bar position and width** are the span's start offset and duration on the current time axis.
- **The solid head of the bar is self time**; the lighter tail is time the span spent waiting on its
  children. A row that is nearly all "tail" is a coordinator, not a bottleneck.
- **Error spans** get a red outline and red text.
- **Orphaned spans** are tagged `ORPHAN` next to the name.
- The duration is printed at the end of each bar.

Rows are virtualized: only the visible window plus a small overscan is in the DOM, so a 10,000-span
trace scrolls at full speed. Loading such a trace takes well under a second, and scrolling, zooming
and filtering all stay in single-digit milliseconds.

### Critical path

The critical path is the chain of work that actually determined the trace's duration. Shorten
something on it and the request gets faster; shorten anything else and nothing changes.

It is computed properly — not by taking the longest child at each level, which is wrong whenever
children overlap. The algorithm walks *backwards* from the root's end:

1. Put a cursor at the root's end time.
2. Find the child still running latest, but no later than the cursor. The gap between that child's
   end and the cursor is the parent's own work, and goes on the path.
3. Recurse into that child over its own window, then move the cursor back to that child's start and
   repeat with the remaining, earlier children.
4. Anything left between the span's start and the cursor is again the parent's own work.

Concurrent children fall out correctly: only the child the parent was actually waiting on at each
moment lands on the path. Children that outlive the window being examined (a fire-and-forget span,
say) are clamped to it rather than dropped.

With *highlight critical path* on (default, toggle `c`), on-path spans are outlined and everything
else fades. The *critical path only* checkbox filters the rows down to the path itself.

### Filtering and search

- **Search** (`/`) matches span name, service name, span id, trace id, status message, and every
  attribute key and value — span attributes and resource attributes alike. Matching rows are bolded.
- **Service** — multi-select; ⌘/Ctrl-click to pick several.
- **Errors only** (`e`) — spans whose status resolved to error.
- **Critical path only** — spans that carry critical path time.

Filters combine with AND. Ancestors of matching spans stay visible so the tree still reads as a tree;
they are simply not bolded. The match count next to the filters tells you how many spans matched out
of the total.

### Span detail panel

Clicking a row (or pressing `Enter`) fills the side panel with:

- **Badges** — kind, status, and where applicable `orphaned` and `on critical path`.
- **Timing** — start offset, total time, self time with its share of total, child count, critical
  path contribution with its share of the trace, and the absolute wall-clock start as ISO-8601.
- **Identity** — trace id, span id, parent span id (or "root span").
- **Span attributes** and **resource attributes**, sorted, with arrays and nested key-value lists
  rendered as JSON.
- **Events** with their offset and attributes (Jaeger `logs` and Zipkin `annotations` map here).
- **Links** — including Jaeger `FOLLOWS_FROM` references.
- **Raw span JSON** exactly as it appeared in the source file, in a collapsed `<details>`.

Several labels carry a small **?** button. It opens a short explanation of the concept — span kinds,
orphaned spans, the critical path, self time, span links, sampling gaps, trace ids — with one link to
a longer article on the site.

### Statistics

Below the waterfall:

- **Service hops** — per service: span count, wall-clock time occupied, self time, tokens, error count. The
  wall-clock column is the *union* of that service's span intervals, so a service with overlapping
  spans is not counted twice. Tokens are summed from usage attributes present on that service's spans.
- **Slowest spans by self time** — the real "what is slow" list. Clicking a row selects and reveals
  that span.
- **Critical path** — total, share of the trace, and the biggest contributors.

### Zoom, pan and the minimap

The time axis is independent of the row list.

- **Drag** horizontally on the bars to pan.
- **Shift + wheel** pans; **Ctrl + wheel** (or a horizontal wheel/trackpad gesture) zooms around the
  pointer. A plain vertical wheel keeps scrolling the rows.
- **`+` / `−` / `0`** zoom in, out and fit the whole trace. The `fit`, `+` and `−` buttons do the same.
- **Double-click a row**, or press `z`, to zoom the axis to that span.
- **The minimap** draws every span as a hairline, coloured by service, with errors in red. Drag
  inside the window to pan; drag outside it to brush a new range; click once to centre.

### Exporting

- **SVG** — the current view (current filters, zoom and critical path highlighting) as a standalone
  vector file. It is generated from the model, not scraped from the DOM, so it contains *every*
  filtered row rather than only the virtualized ones, and it embeds no fonts or external references.
- **PNG** — the same image rasterised at 2× through a local canvas.
- **Copy summary** — a deliberately reduced JSON summary on the clipboard: trace ids, duration,
  services, and per span the id, parent, name, service, kind, depth, start, duration, self time,
  status, orphan flag and critical path contribution. **Attributes, events, resource data and raw
  payloads are removed**, which is what makes it safe to paste into a ticket. There is no permalink
  feature and no hosted state, by design.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `j` / `↓` | move down one row |
| `k` / `↑` | move up one row |
| `h` / `←` | collapse the subtree, or jump to the parent if already collapsed |
| `l` / `→` | expand the subtree, or move down |
| `PageUp` / `PageDown` | move by a screenful |
| `Home` / `End` | first / last row |
| `Enter` | open the span in the detail panel and focus it |
| `/` | focus the search box |
| `z` | zoom the time axis to the selected span |
| `+` / `−` / `0` | zoom in / out / fit the whole trace |
| `e` | toggle errors only |
| `c` | toggle critical path highlighting |
| `?` | open the shortcut list |
| `Esc` | close a popover, clear the search box, or dismiss the welcome screen |

Shortcuts are suppressed while a text field is focused, so typing `e` in the search box searches for
"e".

### Theme

The page follows `prefers-color-scheme` out of the box. The header button cycles
`auto → light → dark`, and the choice is remembered when storage is available. Service colours are
recomputed for the active theme so bars stay legible on both backgrounds.

## Terminal summary tool

The same modules drive a small Node script, useful in a shell or a CI job:

```bash
node tools/trace-summary.mjs demo/healthy-checkout-otlp.json --top 5
```

```text
demo/healthy-checkout-otlp.json  OTLP/JSON
trace id 4bf92f3577b34da6a3ce929d0e0e4736   duration 412ms   spans 17   services 5   depth 6   errors 0

services
  service                   spans       total        self  errors
  payments                      3       190ms       190ms       0
  checkout                      6       394ms        76ms       0
  catalog                       3        74ms        74ms       0
  cart                          2        54ms        54ms       0
  gateway                       3       412ms        18ms       0

slowest spans by self time (top 5)
  1.       165ms    40%  POST api.stripe.com payments
  2.        54ms    13%  SELECT products catalog
  3.        42ms    10%  SELECT cart_items cart
  4.        24ms   5.8%  INSERT orders checkout
  5.        22ms   5.3%  checkout.CheckoutService/Checkout checkout

critical path 412ms (100% of the trace, 17 spans)
       165ms    40%  POST api.stripe.com payments
        54ms    13%  SELECT products catalog
        42ms    10%  SELECT cart_items cart
        24ms   5.8%  INSERT orders checkout
        22ms   5.3%  checkout.CheckoutService/Checkout checkout
```

Read the gateway row: it has three spans covering the full 412ms, but only 18ms of self time. The
gateway is not slow, it is *waiting* — and the single biggest thing it waits on is a 165ms call to an
external payment API, which is 40% of the whole request.

Options:

| Flag | Meaning |
| --- | --- |
| `<file>` | the trace to read; omit it to read stdin |
| `--top N` | how many slow spans and critical path entries to list (default 8) |
| `--json` | print the redacted JSON summary (the same structure as *Copy summary*) instead of the table |
| `--no-color` | never emit ANSI colour; `NO_COLOR` in the environment does the same |

Colour is only used when stdout is a TTY, so piping into a file gives you plain text. Unparseable
input exits with status 1 and a message on stderr.

Piping from another tool works as you would expect:

```bash
curl -s "http://localhost:16686/api/traces/3fa8b2c1d0e94756" | node tools/trace-summary.mjs
```

The orphan case is worth seeing:

```bash
node tools/trace-summary.mjs demo/error-and-orphan-zipkin.json --top 3
```

```text
warning 1 orphaned span(s): their parent span id is not present in this file. Usually the parent was
sampled away, dropped, or context was lost across an async boundary.
```

## Demo traces

`demo/` holds three realistic samples, one per format, each also loadable from the welcome screen:

| File | Format | What it shows |
| --- | --- | --- |
| `healthy-checkout-otlp.json` | OTLP/JSON | A five-service checkout that behaved: gateway → checkout → cart / catalog / payments, with Redis, Postgres and Kafka spans. Useful as a baseline for what "normal" looks like. |
| `slow-database-query-jaeger.json` | Jaeger JSON | A report endpoint where one unindexed `GROUP BY` takes 1.375s of a 1.84s request, followed by an eight-query N+1 loop. Sort by self time and the cause is the first row. |
| `error-and-orphan-zipkin.json` | Zipkin v2 | A failing inventory reservation that surfaces as a 500 at the edge, plus an async `order.failed` consumer whose parent span is not in the export — the classic orphan. Also exercises shared client/server spans. |

The demos are compiled into `demo/embedded.js` so they work over `file://`. After editing or adding
one, regenerate it:

```bash
node tools/build-demos.mjs      # or: npm run build:demos
```

A test fails if the generated file drifts from the JSON sources, and CI checks the same thing.

## How it works

**Parsing.** `src/parsers/detect.js` tries `JSON.parse` on the whole input and falls back to
line-by-line NDJSON. The resulting document is fingerprinted structurally and handed to
`parsers/otlp.js`, `parsers/jaeger.js` or `parsers/zipkin.js`. Each parser emits the same *raw
normalized span*: hex ids, a service name, a span kind from the six-value OpenTelemetry enum, a
resolved status, plain-object attributes, events, links, and the untouched source object under `raw`.

**Time.** OTLP timestamps are epoch *nanoseconds*, around 1.7 × 10¹⁸ — larger than
`Number.MAX_SAFE_INTEGER` (9.0 × 10¹⁵). Parsing them as JS numbers silently loses precision. So
parsers keep them as `BigInt`, `buildTrace` finds the minimum start across the trace, and every span
is then stored as an exact integer *offset* from that origin. Offsets stay exact for traces spanning
days.

**Tree building** (`src/model.js`) assigns each span a uid, links parents, and reports three classes
of real-world breakage instead of crashing on them:

- **Orphans** — the parent span id is not in the file. They become additional roots and are counted
  in a warning banner.
- **Cycles** — a parent chain that loops. The offending link is dropped, with a warning.
- **Duplicate span ids** — Zipkin's shared client/server spans. The copies are chained caller-first,
  and any *other* span naming that id as its parent attaches to the innermost copy, because it was
  emitted by the callee's process. (Getting this wrong makes a service's self time exceed its
  wall-clock time; there is a test for exactly that invariant.)

**Self time** is the span's duration minus the *union* of its children's intervals, clamped to the
parent's own window. Using the union rather than the sum means concurrent children do not
over-subtract, and clamping means a child that outlives its parent cannot produce a negative result.

**Critical path** (`src/criticalPath.js`) implements the backwards walk described
[above](#critical-path), starting from whichever root ends last. Segments are merged and returned
both as a time-ordered list and as a per-span nanosecond total.

**Rendering.** `render/waterfall.js` keeps a pool of row elements keyed by index and positions them
with `transform: translateY()`; only the visible window is materialised. `render/minimap.js` paints
to a canvas at device pixel ratio. `render/detail.js` builds everything through DOM APIs — span names
and attribute values come from an untrusted file and must never be interpreted as markup, so nothing
in the app assigns user data to `innerHTML`.

**Export.** `export.js` writes SVG as a string from the model, then rasterises it to PNG by drawing a
`data:` URL into a canvas. Because the SVG references no external font or image, the canvas is not
tainted and `toBlob` succeeds locally.

## Project layout

```
index.html                  the entire app shell
styles/app.css              one stylesheet, both themes, no external fonts
src/
  parsers/common.js         shared decoding: base64 ids, AnyValue, kinds, error heuristics
  parsers/otlp.js           OTLP/JSON
  parsers/jaeger.js         Jaeger JSON
  parsers/zipkin.js         Zipkin JSON v2
  parsers/detect.js         format sniffing, NDJSON handling, the public entry point
  model.js                  normalized span model, tree building, orphans, self time
  criticalPath.js           backwards-walk critical path analysis
  stats.js                  service rollups, trace stats, duration formatting
  render/waterfall.js       virtualized rows and the time axis
  render/minimap.js         canvas overview and the zoom window
  render/detail.js          span detail panel
  concepts.js               in-app concept explanations and their article links
  theme.js                  light/dark handling and per-service colours
  export.js                 SVG, PNG, redacted JSON, clipboard
  ui.js                     state, filtering, keyboard, zoom/pan, wiring
demo/                       three sample traces + the generated embedded.js
tools/build-demos.mjs       regenerates demo/embedded.js
tools/trace-summary.mjs     terminal summary of a trace file
tests/                      node:test suites and fixtures
```

## Tests

```bash
node --test          # or: npm test
```

Zero dependencies, Node 20+. The suite covers:

- **Parsers** — real-shaped fixtures for all four input formats, base64 and hex ids, numeric and
  string enums, `AnyValue` variants, Jaeger `references` and `logs`, Zipkin annotations and shared
  spans, and each format's error heuristics.
- **Detection** — every format, NDJSON with CRLF and blank lines, and the failure modes (empty input,
  malformed JSON, unknown structure, zero spans).
- **Tree building** — depth-first ordering, exact nanosecond offsets, self time (including the union
  rule and out-of-window children), orphan detection, cycle breaking, inverted timestamps, and a
  10,000-span build.
- **Critical path** — a hand-computed six-span layout, sequential children, fully concurrent
  children, a child that outlives its parent, zero-duration spans, multiple roots, and a 2,000-deep
  chain.
- **Statistics** — service rollups with overlapping spans, slowest-by-self-time ordering, duration
  and percentage formatting, axis tick spacing.
- **End to end** — every demo and fixture through the real pipeline, invariants such as
  `selfTime ≤ duration` per span and per service, SVG output being well-formed and escaped, the
  redacted summary containing no attributes, and the CLI running against every demo.
- **App contract** — every element id and `data-role` that `src/ui.js` queries exists in
  `index.html`, every relative import resolves on disk (there is no bundler to catch a typo), the
  stylesheet defines both themes, and nothing in the app can make a network call.

CI (`.github/workflows/ci.yml`) runs the suite on Node 20, 22 and 24, and verifies that
`demo/embedded.js` is up to date.

## Limitations and known trade-offs

- **One trace at a time.** If a file contains several trace ids, all spans are rendered together and
  a warning says so. It is occasionally useful, but the layout assumes one request.
- **No protobuf.** OTLP over the wire is usually binary protobuf; this reads the JSON encoding only.
  Convert with `otelcol` or your language's OTLP JSON exporter first.
- **Very large files.** 10k spans is comfortable. Beyond roughly 100k spans the limit is
  `JSON.parse` and browser memory, not the renderer — the file is fully materialised in the tab.
- **Clock skew is shown, not corrected.** If a child span starts before its parent, that is what you
  will see. Corrupting timestamps to make the picture tidy would hide a real problem; skew between
  hosts is a genuine finding.
- **Error detection for Jaeger and Zipkin is heuristic.** Neither format has a status field, so the
  viewer follows their UIs' conventions. A service that reports failure some other way will not be
  flagged.
- **Zipkin shared spans are nested, not merged.** Showing both the client's and the server's view
  makes network time visible, at the cost of one extra row per hop.
- **No permalinks.** Sharing a URL would require uploading the trace somewhere. *Copy summary*
  exists instead.
- **Not a backend.** No search across traces, no aggregation over time, no service map. It reads one
  export.

## Further reading

Background on the concepts the viewer surfaces, from distributed-tracing.com:

- [Span lifecycle and parent-child relationships](https://www.distributed-tracing.com/distributed-tracing-fundamentals-architecture/span-lifecycle-and-parent-child-relationships/)
- [Debugging orphaned spans in async workflows](https://www.distributed-tracing.com/distributed-tracing-fundamentals-architecture/span-lifecycle-and-parent-child-relationships/debugging-orphaned-spans-in-async-workflows/)
- [Finding latency bottlenecks with critical path analysis](https://www.distributed-tracing.com/trace-debugging-and-signal-correlation/finding-latency-bottlenecks-with-critical-path-analysis/)
- [Identifying slow database queries in traces](https://www.distributed-tracing.com/trace-debugging-and-signal-correlation/finding-latency-bottlenecks-with-critical-path-analysis/identifying-slow-database-queries-in-traces/)
- [Choosing between head-based and tail-based sampling](https://www.distributed-tracing.com/distributed-tracing-fundamentals-architecture/choosing-between-head-based-and-tail-based-sampling/)
- [Adding trace ids to application logs](https://www.distributed-tracing.com/trace-debugging-and-signal-correlation/correlating-logs-metrics-and-traces/adding-trace-ids-to-application-logs/)

Specifications:

- [OTLP trace service protobuf definition](https://github.com/open-telemetry/opentelemetry-proto/blob/main/opentelemetry/proto/collector/trace/v1/trace_service.proto)
- [Zipkin API v2 specification](https://zipkin.io/zipkin-api/)
- [Jaeger API reference](https://www.jaegertracing.io/docs/latest/apis/)

## License

MIT — see [LICENSE](LICENSE). Copyright distributed-tracing.com.


---

## agent-trace v2: local Claude Code and Codex sessions

This fork adds a local Node CLI and a JSONL adapter while preserving the upstream client-side trace waterfall, parallel span visualization, and expandable span details. The CLI has no external runtime dependencies, database, or authentication.

```sh
npx . --demo       # serve the built-in realistic demo
npx .              # select the newest local Claude Code or Codex .jsonl session
npm test
npm run benchmark # measure 10k-span model construction on this machine
```

The CLI searches `~/.claude/projects/` and `~/.codex/` recursively, then serves on an available `127.0.0.1` port. Open the URL printed by the CLI in a browser. Stop with Ctrl-C. The executable is `cli/dev-server.js`; `package.json` exposes it as the `agent-trace` command. The browser imports `src/adapters/agent-jsonl.js` directly as a native JavaScript module: no TypeScript loader, transpiler, build step, or runtime dependency is needed.

Assistant turns are parent spans; tool calls (including Read, Edit, Bash, Grep and Subagent) appear as child spans. Tool spans use available call and result timestamps from the JSONL session; unmatched calls are marked pending rather than assigned a guessed duration. Tool inputs, outputs and diffs are exposed in the detail panel. The header and span details show token totals, and the service rollup includes tokens. Agent JSONL cost is an estimate based on the default **$3/M input** and **$15/M output** rates and reported token counts, not provider billing; edit `DEFAULT_RATES` in `src/adapters/agent-jsonl.js` for other pricing. OTLP cost is shown only when supplied in the trace; the viewer does not guess provider pricing.

**Export HTML** downloads an offline interactive snapshot. It redacts sensitive attribute keys, common credential formats and home-directory paths before embedding sanitized span details. Raw source JSONL is excluded. Redaction is heuristic; review snapshots before sharing because unusual secrets may not be detected.
