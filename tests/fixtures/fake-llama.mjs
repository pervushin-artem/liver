// Поддельный llama-server для тестов шлюза моделей (tests/test-model-gateway.mjs): без модели и
// видеокарты, на любой системе. Повторяет то, что видно у настоящего llama-server (сборка
// b13368, записано спайком 2 и снято с живого сервера):
// - POST /v1/responses: поток SSE (event: + data:, те же типы событий и поля) или JSON;
// - 400 «Cannot use response_format or json_schema with tools.» при схеме вместе с инструментами;
// - инструменты type "namespace" молча пропускает (их нет у модели);
// - 401 без ключа (кроме /health), /slots и /metrics — 501;
// - CORS: отражает любой Origin (поэтому сверка Origin — в шлюзе);
// - пока «грузится модель» — 503 {"error":{"message":"Loading model","type":"unavailable_error","code":503}};
// - model в ответе — путь к файлу модели (шлюз заменяет его на id).
// Что ответит модель, задаёт script(body, n) → { text } | { call: { name, arguments } } |
// { status, error } | { hang: true } | { stallAfter: k } | { breakAfter: k }, плюс delayMs.

import http from "node:http";

export const MODEL_PATH = "/models/fake-model-Q4_K_M.gguf";
const id = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 14)}`;

export function startFakeLlama({ apiKey, port = 0, script = () => ({ text: "ok" }), loadingRequests = 0 } = {}) {
  const requests = [];
  const sockets = new Set();
  const state = { script, loading: loadingRequests, hits: 0, namespaceSkipped: 0, seenHeaders: [] };

  const json = (res, status, body, extra = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), server: "llama.cpp", ...extra });
    res.end(text);
  };

  const server = http.createServer(async (req, res) => {
    const cors = { "access-control-allow-origin": req.headers.origin ?? "" };
    const path = req.url.split("?")[0];
    if (req.method === "OPTIONS") { res.writeHead(200, { ...cors, "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET, POST" }); res.end(); return; }
    if (path === "/health") return json(res, 200, { status: "ok" }, cors);
    if (req.headers.authorization !== `Bearer ${apiKey}`) return json(res, 401, { error: { code: 401, message: "Invalid API Key", type: "authentication_error" } }, cors);
    if (path === "/slots" || path === "/metrics") return json(res, 501, { error: { code: 501, message: "This server does not support this endpoint.", type: "not_supported_error" } }, cors);
    if (path === "/props") return json(res, 200, { model_path: MODEL_PATH }, cors);
    if (!(req.method === "POST" && path === "/v1/responses")) return json(res, 404, { error: { code: 404, message: "File Not Found", type: "not_found_error" } }, cors);

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    state.hits++;
    state.seenHeaders.push({ ...req.headers });
    if (state.loading > 0) { state.loading--; return json(res, 503, { error: { message: "Loading model", type: "unavailable_error", code: 503 } }, cors); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return json(res, 500, { error: { code: 500, message: "parse error", type: "server_error" } }, cors); }
    requests.push(body);
    if (!body.input) return json(res, 400, { error: { code: 400, message: "'input' is required", type: "invalid_request_error" } }, cors);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    if (tools.length && (body.text?.format?.type === "json_schema" || body.response_format)) {
      return json(res, 400, { error: { code: 400, message: "Cannot use response_format or json_schema with tools.", type: "invalid_request_error" } }, { ...cors, connection: "close" });
    }
    state.namespaceSkipped += tools.filter((t) => t.type === "namespace").length;

    const plan = { text: "ok", ...(await state.script(body, requests.length)) };
    if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
    if (plan.status) return json(res, plan.status, { error: plan.error ?? { code: plan.status, message: "error", type: "server_error" } }, cors);
    if (plan.hang) return; // держит соединение, ничего не шлёт

    const respId = id("resp");
    const item = plan.call
      ? { id: id("fc"), type: "function_call", status: "completed", arguments: plan.call.arguments, call_id: id("call"), name: plan.call.name }
      : { type: "message", status: "completed", id: id("msg"), content: [{ type: "output_text", annotations: [], logprobs: [], text: plan.text }], role: "assistant" };
    const completed = {
      id: respId, object: "response", created_at: 1, completed_at: 1, status: "completed", incomplete_details: null, model: MODEL_PATH,
      output: [item], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13, input_tokens_details: { cached_tokens: 0 } },
    };
    if (!body.stream) return json(res, 200, completed, cors);

    const events = [
      { type: "response.created", response: { id: respId, object: "response", status: "in_progress", model: MODEL_PATH } },
      { type: "response.in_progress", response: { id: respId, object: "response", status: "in_progress" } },
    ];
    if (plan.call) {
      events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } });
      for (const piece of plan.call.arguments.match(/.{1,6}/gs) ?? []) events.push({ type: "response.function_call_arguments.delta", delta: piece, item_id: item.id, output_index: 0 });
      events.push({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: plan.call.arguments });
    } else {
      events.push({ type: "response.output_item.added", output_index: 0, item: { content: [], id: item.id, role: "assistant", status: "in_progress", type: "message" } });
      events.push({ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } });
      for (const piece of plan.text.match(/.{1,5}/gsu) ?? []) events.push({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: piece });
      events.push({ type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: plan.text });
      events.push({ type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", annotations: [], logprobs: [], text: plan.text } });
    }
    events.push({ type: "response.output_item.done", output_index: 0, item });
    events.push({ type: "response.completed", response: completed });

    res.writeHead(200, { ...cors, "content-type": "text/event-stream", server: "llama.cpp", "x-accel-buffering": "no" });
    for (let i = 0; i < events.length; i++) {
      if (plan.stallAfter === i) return; // поток замер: ни данных, ни конца
      if (plan.breakAfter === i) { setTimeout(() => res.socket.destroy(), 50); return; } // обрыв после отправленного
      // Блоки режутся по живому — посреди байтов UTF-8, чтобы шлюз собирал их через границы кусков.
      const block = Buffer.from(`event: ${events[i].type}\ndata: ${JSON.stringify(events[i])}\n\n`, "utf8");
      const cut = Math.floor(block.length / 2);
      res.write(block.subarray(0, cut));
      res.write(block.subarray(cut));
    }
    res.end();
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({
      port: server.address().port,
      url: `http://127.0.0.1:${server.address().port}`,
      requests,
      state,
      setScript(next) { state.script = next; },
      close() { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(() => r())); },
    }));
  });
}

// --- программой: поддельный движок для сервера моделей (tests/test-model-server.mjs) -------
// node fake-llama.mjs -m <модель> --port <порт> … — как llama-server: ключ берёт из LLAMA_API_KEY,
// пишет в журнал те же строки, что настоящий («listening», сон). Поведение — переменными:
// FAKE_LLAMA_RECORD   файл: строка JSON на запуск (argv, есть ли ключ в env и в argv — без ключа)
// FAKE_LLAMA_LOAD_MS  «грузит модель»: столько порт закрыт
// FAKE_LLAMA_CRASH_MS упасть через столько после старта (код 1)
// FAKE_LLAMA_OOM      упасть сразу со строкой нехватки видеопамяти
// FAKE_LLAMA_CUDA     из папки с «cuda» в имени --list-devices называет CUDA0 (сборка CUDA)
// FAKE_LLAMA_CUDA_CRASH  с --device CUDA0 упасть сразу (драйвер старше runtime CUDA)
// FAKE_LLAMA_CUDA_FAIL   с --device CUDA0: oom — нехватка видеопамяти, port_busy — порт занят,
//                        hang — не открыть порт никогда (зависла загрузка)
// FAKE_LLAMA_CUDA_CRASH_MS  с --device CUDA0 упасть через столько после «готов»
// FAKE_LLAMA_SLEEP_MS «уснуть» через столько (строка журнала), FAKE_LLAMA_WAKE_MS — проснуться
// FAKE_LLAMA_SCRIPT   JSON-массив ответов по номеру запроса (как у script; кончился — «ok») или
//                     объект { "<слово из сообщения>": [ответы по шагам хода] }: шаг — сколько
//                     результатов инструментов пришло после последнего сообщения человека
// FAKE_LLAMA_REQUESTS файл: строка JSON на запрос — имена инструментов, max_output_tokens, ввод
// Сравнение по настоящему пути: на macOS временная папка /var/… — ссылка на /private/var/…,
// а import.meta.url уже раскрыт (иначе копия-«движок» молча выходила с кодом 0).
const asMain = async () => {
  if (!process.argv[1]) return false;
  const { realpathSync } = await import("node:fs");
  const { pathToFileURL, fileURLToPath } = await import("node:url");
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); }
  catch { return import.meta.url === pathToFileURL(process.argv[1]).href; }
};
if (await asMain()) {
  const { appendFileSync } = await import("node:fs");
  const argv = process.argv.slice(2);
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const env = process.env;
  if (argv.includes("--list-devices")) {
    // Сборка CUDA видит только NVIDIA (CUDA0); без FAKE_LLAMA_CUDA — как сборка Vulkan.
    if (env.FAKE_LLAMA_CUDA && /cuda/i.test(process.cwd())) process.stdout.write("Available devices:\n  CUDA0: NVIDIA GeForce RTX 5080 (16303 MiB, 15022 MiB free)\n");
    else process.stdout.write("Available devices:\n  Vulkan0: NVIDIA GeForce RTX 5080 (16302 MiB, 15000 MiB free)\n  Vulkan1: Intel(R) UHD Graphics 770 (16270 MiB, 16000 MiB free)\n");
    process.exit(0);
  }
  const key = env.LLAMA_API_KEY ?? "";
  if (env.FAKE_LLAMA_RECORD) {
    appendFileSync(env.FAKE_LLAMA_RECORD, `${JSON.stringify({ pid: process.pid, at: Date.now(), argv, cwd: process.cwd(), keyInEnv: key.length >= 32, keyInArgv: Boolean(key) && argv.some((a) => a.includes(key)) })}\n`);
  }
  if (env.FAKE_LLAMA_CUDA_CRASH && argv.includes("CUDA0")) {
    process.stderr.write("ggml_cuda_init: failed to initialize CUDA: CUDA driver version is insufficient for CUDA runtime version\n");
    process.exit(1);
  }
  const onCuda = argv.includes("CUDA0");
  if (onCuda && env.FAKE_LLAMA_CUDA_FAIL === "oom") {
    process.stderr.write("ggml_backend_cuda_buffer_type_alloc_buffer: allocating 6000.00 MiB on device 0: cudaMalloc failed: out of memory\n");
    process.exit(1);
  }
  if (onCuda && env.FAKE_LLAMA_CUDA_FAIL === "port_busy") {
    process.stderr.write("main: couldn't bind HTTP server socket, hostname: 127.0.0.1\n");
    process.exit(1);
  }
  if (onCuda && env.FAKE_LLAMA_CUDA_FAIL === "hang") await new Promise(() => setInterval(() => {}, 60_000));
  if (env.FAKE_LLAMA_OOM) {
    process.stderr.write("ggml_vulkan: Device memory allocation of size 6000000000 failed.\nggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory\n");
    process.exit(1);
  }
  if (!key) { process.stderr.write("fake: no LLAMA_API_KEY\n"); process.exit(3); }
  await new Promise((r) => setTimeout(r, Number(env.FAKE_LLAMA_LOAD_MS || 0)));
  const plans = env.FAKE_LLAMA_SCRIPT ? JSON.parse(env.FAKE_LLAMA_SCRIPT) : [];
  const script = (body, n) => {
    if (env.FAKE_LLAMA_REQUESTS) {
      appendFileSync(env.FAKE_LLAMA_REQUESTS, `${JSON.stringify({ n, tools: (body.tools ?? []).map((t) => t.name ?? t.type), maxOutputTokens: body.max_output_tokens ?? null, instructions: body.instructions ?? "", input: body.input })}\n`);
    }
    if (Array.isArray(plans)) return plans[n - 1] ?? { text: "ok" };
    const input = Array.isArray(body.input) ? body.input : [];
    const last = input.findLastIndex((item) => item.role === "user");
    const said = last >= 0 ? JSON.stringify(input[last].content ?? "") : "";
    const marker = Object.keys(plans).find((word) => said.includes(word));
    const step = input.slice(last + 1).filter((item) => item.type === "function_call_output").length;
    return (marker && plans[marker][step]) || { text: "ok" };
  };
  const server = await startFakeLlama({ apiKey: key, port: Number(arg("--port")), script });
  process.stderr.write(`main: model loaded\nmain: server is listening on http://127.0.0.1:${server.port}\n`);
  if (onCuda && env.FAKE_LLAMA_CUDA_CRASH_MS) setTimeout(() => { process.stderr.write("CUDA error: an illegal memory access was encountered\n"); process.exit(1); }, Number(env.FAKE_LLAMA_CUDA_CRASH_MS));
  if (env.FAKE_LLAMA_CRASH_MS) setTimeout(() => { process.stderr.write("fake: crash\n"); process.exit(1); }, Number(env.FAKE_LLAMA_CRASH_MS));
  if (env.FAKE_LLAMA_SLEEP_MS) {
    setTimeout(() => process.stderr.write("srv  handle_sleep: server is entering sleeping state\n"), Number(env.FAKE_LLAMA_SLEEP_MS));
    if (env.FAKE_LLAMA_WAKE_MS) setTimeout(() => process.stderr.write("srv  handle_sleep: server is exiting sleeping state\n"), Number(env.FAKE_LLAMA_WAKE_MS));
  }
}
