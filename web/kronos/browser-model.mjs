const assets = new URL("./assets/", import.meta.url);
const prefix = "NeoQuasar/Kronos-small@901c26c13326+0e0117387f39+67b630e67f6a/scanner-v1/browser-fp32-v1";
const names = ["encode", "decode", "first", "second"];
const factors = ["open", "high", "low", "close", "volume"];

async function fetchAsset(name, signal) {
  const response = await fetch(new URL(name, assets), { cache: "force-cache", signal });
  if (!response.ok) throw new Error("Kronos asset could not load: " + name);
  return response;
}

export async function readPart(part, signal, progress) {
  const timeout = new AbortController();
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let timer, reader;
  let offset = 0;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => timeout.abort(new Error("Kronos download stalled. Resume scanner to retry.")), 45000);
  };
  try {
    wait();
    const response = await fetchAsset(part.file, combined);
    const bytes = new Uint8Array(part.size);
    reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > bytes.length) throw new Error("Kronos asset has an unexpected size.");
      bytes.set(value, offset);
      offset += value.byteLength;
      progress(offset);
      wait();
    }
    if (offset !== bytes.length) throw new Error("Kronos model download was incomplete. Resume scanner to retry.");
    return bytes;
  } catch (error) {
    combined.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => {});
  }
}

export async function loadModel(progress, signal) {
  const limit = AbortSignal.timeout(45000);
  const response = await fetchAsset("manifest.json", signal ? AbortSignal.any([signal, limit]) : limit);
  const manifest = await response.json();
  if (manifest.version !== prefix) throw new Error("Unexpected Kronos checkpoint version.");
  const runtime = new URL("ort.wasm.min.mjs", assets);
  const ort = await import(runtime.href);
  ort.env.wasm.numThreads = 1; // Works on ordinary HTTPS without cross-origin isolation.
  ort.env.wasm.wasmPaths = assets.href;
  const total = names.flatMap((name) => manifest.graphs[name]).reduce((sum, part) => sum + part.size, 0);
  let downloaded = 0;
  progress(downloaded, total);
  const models = {};
  try {
    for (const name of names) {
      const parts = manifest.graphs[name];
      const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.size, 0));
      let offset = 0;
      for (const part of parts) {
        if (!new RegExp("^" + name + "\\.[0-9]+\\.bin$").test(part.file)) throw new Error("Unexpected model asset name.");
        const content = await readPart(part, signal, (received) => progress(downloaded + received, total));
        const digest = await crypto.subtle.digest("SHA-256", content);
        const hex = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
        if (hex !== part.sha256 || content.byteLength !== part.size) throw new Error("Kronos asset failed integrity verification.");
        bytes.set(content, offset);
        offset += content.byteLength;
        downloaded += content.byteLength;
        progress(downloaded, total);
      }
      signal?.throwIfAborted();
      models[name] = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
      signal?.throwIfAborted();
    }
    return { ort, models, version: manifest.version };
  } catch (error) {
    await Promise.allSettled(Object.values(models).map((session) => session.release()));
    throw error;
  }
}

export function features(rows) {
  const source = rows.map((bar) => {
    const fields = factors.map((name) => bar[name]);
    // Kronos' official predictor estimates amount as volume × mean(OHLC).
    return [...fields, fields[4] * (fields[0] + fields[1] + fields[2] + fields[3]) / 4].map(Math.fround);
  });
  const means = factors.concat("amount").map((_, j) => Math.fround(source.reduce((sum, bar) => sum + bar[j], 0) / source.length));
  const scales = means.map((mean, j) =>
    Math.fround(Math.sqrt(source.reduce((sum, bar) => sum + (bar[j] - mean) ** 2, 0) / source.length) + 1e-5));
  const values = Float32Array.from(source.flatMap((row) => row.map((value, j) =>
    Math.max(-5, Math.min(5, Math.fround(value - means[j]) / scales[j])))));
  return { values, means, scales };
}

export function stamp(timestamp) {
  const date = new Date(timestamp * 1000);
  return [date.getUTCMinutes(), date.getUTCHours(), (date.getUTCDay() + 6) % 7, date.getUTCDate(), date.getUTCMonth() + 1];
}

export function randomFor(key) {
  let state = 2166136261;
  for (const char of key) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state += 0x6D2B79F5;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function sample(scores, random, topP = .9) {
  // Temperature 1 and the official top-p rule, including the first token crossing p.
  const order = Array.from({ length: scores.length }, (_, index) => index).sort((a, b) => scores[b] - scores[a]);
  const normalized = order.map((i) => Math.exp(scores[i] - scores[order[0]]));
  const cutoff = topP * normalized.reduce((sum, value) => sum + value, 0);
  let size = 0, cumulative = 0;
  do { cumulative += normalized[size++]; } while (cumulative <= cutoff && size < order.length);
  let choice = random() * cumulative;
  for (let i = 0; i < size; i++) {
    choice -= normalized[i];
    if (choice < 0) return order[i];
  }
  return order[size - 1];
}

function append(previous, ids, batch, length) {
  const result = new BigInt64Array(batch * (length + 1));
  for (let i = 0; i < batch; i++) {
    result.set(previous.subarray(i * length, (i + 1) * length), i * (length + 1));
    result[(i + 1) * (length + 1) - 1] = ids[i];
  }
  return result;
}

export async function paths(model, symbol, rows, step, length, count, signal, choose = sample) {
  const { ort, models } = model;
  const { values, means, scales } = features(rows);
  const tensor = (type, data, dims) => new ort.Tensor(type, data, dims);
  const encoded = await models.encode.run({ values: tensor("float32", values, [1, rows.length, 6]) });
  const repeat = (source) => {
    const buf = new BigInt64Array(count * source.length);
    for (let i = 0; i < count; i++) buf.set(source, i * source.length);
    return buf;
  };
  let first = repeat(encoded.first.data), second = repeat(encoded.second.data);
  const times = rows.map((bar) => bar.time);
  const random = randomFor(symbol + ":" + step + ":" + times.at(-1) + ":" + length);
  let n = rows.length;
  for (let stepIndex = 0; stepIndex < length; stepIndex++, n++) {
    signal?.throwIfAborted();
    const single = Float32Array.from(times.flatMap(stamp));
    const calendar = new Float32Array(count * single.length);
    for (let i = 0; i < count; i++) calendar.set(single, i * single.length);
    const prior = await models.first.run({
      first: tensor("int64", first, [count, n]), second: tensor("int64", second, [count, n]),
      calendar: tensor("float32", calendar, [count, n, 5]),
    });
    const select = (scores) => BigInt64Array.from(Array.from({ length: count }, (_, i) => {
      const size = scores.dims[1];
      return BigInt(choose(scores.data.subarray(i * size, (i + 1) * size), random));
    }));
    const a = select(prior.scores);
    const next = await models.second.run({ context: prior.context, sampled: tensor("int64", a, [count, 1]) });
    signal?.throwIfAborted();
    first = append(first, a, count, n);
    second = append(second, select(next.scores), count, n);
    times.push(times.at(-1) + step);
  }
  const decoded = await models.decode.run({
    first: tensor("int64", first, [count, n]), second: tensor("int64", second, [count, n]),
  });
  return Array.from({ length: count }, (_, path) => Array.from({ length }, (_, index) => {
    const offset = (path * n + rows.length + index) * 6;
    return means.slice(0, 4).map((mean, j) => Math.fround(decoded.values.data[offset + j] * scales[j] + mean));
  }));
}
