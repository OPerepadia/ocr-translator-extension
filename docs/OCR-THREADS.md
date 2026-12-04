# OCR threads

OCR runs on several CPU cores. Chrome and Firefox do this in different ways,
because Firefox does not let extensions use ONNX Runtime's own threads.

## Chrome: ONNX Runtime threads

ONNX Runtime's threads need `SharedArrayBuffer`, which needs cross-origin
isolation. The Chrome build sets `cross_origin_embedder_policy` and
`cross_origin_opener_policy` in the manifest (`wxt.config.ts`), so the OCR
worker in the offscreen document is isolated.

`defaultThreadCount()` in `ort-env.ts` picks the thread count: half the logical
cores, at most 8. More threads were slower in tests, since they share physical
cores. Chrome uses no helper workers: with threads on, they made OCR slower.

With isolation, extension pages cannot load cross-origin images or frames that
lack CORS or CORP headers. None do today.

## Firefox: helper workers

Firefox does not support those manifest keys
([bug 1673477](https://bugzilla.mozilla.org/show_bug.cgi?id=1673477)), so
ONNX Runtime runs on one thread there. Instead, the OCR worker starts helper
workers, and each one loads its own copy of the models it needs:

```text
event page
  -> OCR worker (paddle.worker.ts, PaddleEngine)
       -> helper workers (session-helper.worker.ts)
```

What runs on the helpers:

- Line recognition: each helper reads the next unread line.
- The layout model, on the last helper, while the others read lines.
- For the manga model, the detection of each turned text region.

What stays on the OCR worker: page detection, the script classifier, cropping,
decoding, and grouping. The manga model also runs the layout model there before
reading, because the progress bar needs the region count first.

### Sharing the work

`runOnLanes()` in `lanes.ts` shares a list of model runs between the OCR worker
and the helpers. Results keep their order.

A model run blocks the OCR worker, so replies from helpers wait until it is
done. For that reason, the OCR worker reads lines only until a helper is ready.
After that, it only hands out lines. If the helpers are not ready yet, as on
the first run, the OCR worker reads lines itself and the helpers join when
they are ready.

Every model run on the OCR worker goes through `inTurn()` in `engine.ts`, so
runs there happen one at a time. ONNX Runtime can fail when several runs in
one worker overlap.

### Helper count and memory

`defaultHelperCount()` in `session-pool.ts` starts one helper per physical core
(half the logical cores), at most 6, and none on machines with fewer than 4
logical cores.

Each helper costs about 65 MB. To keep it that low, the OCR worker compiles
ONNX Runtime's WASM once and sends the compiled module to the helpers
(`compileOrtWasm()` and `useCompiledWasm()` in `ort-env.ts`). Without this,
each helper compiles its own copy and costs about 180 MB.

Helpers stop after 5 minutes without work and start again when needed.

### Failures

If a helper fails, the OCR worker does that helper's task itself and keeps
reading from there. A new helper takes the failed one's place on the next
request. After 3 failed helpers, the pool stops starting new ones.

## WebGPU

The WebGPU backend uses no threads and no helpers. The work runs on the GPU,
where more workers would only compete with each other.

## Speed

Measured on a machine with 12 logical cores, with synthetic test images:

| Model    | Image             | Firefox, before → after | Chrome, before → after |
| -------- | ----------------- | ----------------------- | ---------------------- |
| Standard | 50 lines          | 11.5 s → 3.2 s          | 12.1 s → 3.1 s         |
| Standard | 6 lines           | 2.3 s → 0.9 s           | 2.1 s → 0.66 s         |
| Manga    | 50 lines          | 22.8 s → 5.9 s          | 23.4 s → 6.1 s         |
| Manga    | 12 speech bubbles | 5.3 s → 2.0 s           | 5.5 s → 1.7 s          |

## Updating ONNX Runtime

`ORT_WASM_FILE` in `ort-env.ts` must match the WASM file in `src/public/ort/`.
If it does not, OCR still works, but each helper compiles its own copy of the
WASM and uses more memory.

ONNX Runtime has no option to take a compiled module, so `useCompiledWasm()`
replaces `WebAssembly.instantiateStreaming` for ONNX Runtime's first call. If
a new version loads its WASM another way, the same fallback applies. Check
the extension's memory after an upgrade.

## Tests

- `lanes.test.ts` and `session-pool.test.ts` cover sharing the work, helper
  failures, and idle shutdown.
- The Chrome and Firefox browser tests run OCR in the built extension.
