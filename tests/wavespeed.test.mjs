import test from "node:test";
import assert from "node:assert/strict";
import { buildWaveSpeedRequest, classifyWaveSpeedModels, fetchWaveSpeedModels, runWaveSpeed, waveSpeedDefaults } from "../wavespeed.js";

const request = { prompt: "雨后山林，1216x832" };
const build = (options = {}, overrides = {}) => buildWaveSpeedRequest(
  { ...waveSpeedDefaults, ...options }, { ...request, ...overrides }, text => text
);
const key = "mock-only";
const signal = new AbortController().signal;

test("natural language, manual dimensions and model-specific parameters", () => {
  assert.deepEqual(build().body, { prompt: "雨后山林", size: "1216*832" });
  assert.deepEqual(build({ wavespeedPrefix: "描绘", wavespeedSuffix: "工笔" },
    { change: "飞鸟, 832x1216", width: 512, height: 768 }).body,
    { prompt: "描绘 飞鸟 工笔", size: "512*768" });
  assert.deepEqual(build({ wavespeedSendSize: "false", wavespeedExtra: '{"aspect_ratio":"16:9"}' }).body,
    { prompt: "雨后山林", aspect_ratio: "16:9" });
  assert.equal(build({ aiAutonomousResolution: "false" }).body.size, "1024*1024");
});

test("invalid input is rejected before billing", async () => {
  assert.throws(() => build({ wavespeedModel: "https://other.test/api" }));
  assert.throws(() => build({ wavespeedExtra: "[]" }));
  assert.throws(() => build({}, { isVideo: true }));
  assert.throws(() => build({}, { prompt: "" }));
  await assert.rejects(runWaveSpeed(build(), "", signal), /API Key/);
});

test("one authenticated submission, polling, anonymous CDN download", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options });
    if (options.method === "POST") return Response.json({ code: 200, data: { id: "123", status: "created" } });
    if (options.method === "GET") return Response.json({ data: { status: "completed", outputs: ["https://cdn.test/output"] } });
    return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  });
  const result = await runWaveSpeed(build(), key, signal);
  assert.equal(result.type, "image/png");
  assert.deepEqual(calls.map(c => c.url), [
    "https://api.wavespeed.ai/api/v3/wavespeed-ai/z-image/turbo",
    "https://api.wavespeed.ai/api/v3/predictions/123/result",
    "https://cdn.test/output"
  ]);
  assert.deepEqual(calls.map(c => c.headers.Authorization), ["Bearer " + key, "Bearer " + key, undefined]);
});

test("SillyTavern proxy and synchronous base64 output", async t => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.startsWith("/proxy/"));
    assert.equal(options.headers["X-CSRF-Token"], "mock");
    return Response.json({ data: { status: "completed", outputs: ["iVBORw0KGgo="] } });
  });
  const result = await runWaveSpeed(build({ wavespeedExtra: '{"enable_base64_output":true}' }), key, signal, { "X-CSRF-Token": "mock" });
  assert.equal(result.type, "image/png");
});

test("terminal errors and missing outputs never resubmit", async t => {
  const responses = [
    Response.json({ message: "Unauthorized" }, { status: 401 }),
    Response.json({ code: 400, message: "bad model" }),
    Response.json({ data: { status: "failed", error: "failure" } }),
    Response.json({ data: { status: "completed", outputs: [] } })
  ];
  const fetchMock = t.mock.method(globalThis, "fetch", async () => responses.shift());
  for (const message of [/Unauthorized/, /bad model/, /failure/, /未返回图片/]) {
    await assert.rejects(runWaveSpeed(build(), key, signal), message);
  }
  assert.equal(fetchMock.mock.callCount(), 4);
});

function model(model_id, type, properties, required = []) {
  return { model_id, type, api_schema: { api_schemas: [{ request_schema: { properties, required } }] } };
}

const catalog = [
  model("bytedance/seedream-v5.5", "text-to-image", { prompt: {}, resolution: {} }),
  model("bytedance/seedream-v5.5/edit", "image-to-image", { prompt: {}, images: { type: "array" } }, ["images"]),
  model("example/retouch", "image-to-image", { prompt: {}, image: { type: "string" } }),
  model("example/video", "image-to-video", { prompt: {}, image: {} }),
  model("example/upscale", "image-to-image", { image: {} }),
  model("example/both", "text-to-image", { prompt: {}, reference_images: { type: "array" } })
];

test("model detection uses authenticated GET and distinguishes reference inputs from video", async t => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.wavespeed.ai/api/v3/models");
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, "Bearer " + key);
    return Response.json({ code: 200, data: catalog });
  });
  const { generation, editing } = await fetchWaveSpeedModels(key, signal);
  assert.deepEqual([...generation.keys()], ["bytedance/seedream-v5.5", "example/both"]);
  assert.deepEqual([...editing.keys()], ["bytedance/seedream-v5.5/edit", "example/retouch", "example/both"]);
  const info = generation.get("bytedance/seedream-v5.5");
  assert.deepEqual(build({ wavespeedModel: info.id, wavespeedModelInfo: info }).body, { prompt: "雨后山林" });
});

test("catalog errors, empty results and unauthenticated detection", async t => {
  assert.throws(() => classifyWaveSpeedModels([]), /未检测到/);
  assert.throws(() => classifyWaveSpeedModels(null), /无法识别/);
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ code: 401, message: "invalid" }, { status: 401 }));
  await assert.rejects(fetchWaveSpeedModels("", signal), /API Key/);
  await assert.rejects(fetchWaveSpeedModels(key, signal), /401/);
  assert.equal(mock.mock.callCount(), 1);
});

const reference = "data:image/png;base64,iVBORw0KGgo=";
const edit = { change: "原图{修图}", retouchImage: reference, retouchPrompt: "改为冬日" };

test("edits use the selected model, its input shape and independent parameters", () => {
  const { editing } = classifyWaveSpeedModels(catalog);
  for (const [id, info] of editing) {
    const input = build({
      wavespeedEditModel: "https://api.wavespeed.ai/api/v3/" + id,
      wavespeedEditModelInfo: info,
      wavespeedExtra: '{"seed":1}',
      wavespeedEditExtra: '{"seed":2}'
    }, edit);
    assert.equal(input.model, id);
    const field = id === "example/retouch" ? "image" : id === "example/both" ? "reference_images" : "images";
    assert.deepEqual(input.body, { seed: 2, prompt: edit.retouchPrompt, [field]: field === "image" ? reference : [reference] });
  }
});

test("manual editing fallback never silently submits text-only generation", () => {
  const settings = { wavespeedEditModel: "unknown/edit" };
  assert.deepEqual(build(settings, edit).body.images, [reference]);
  assert.equal(build({ ...settings, wavespeedEditField: "image" }, edit).body.image, reference);
  assert.throws(() => build({}, edit), /选择修图模型/);
  assert.throws(() => build(settings, { ...edit, retouchImage: "" }), /参考图/);
  assert.throws(() => build(settings, { ...edit, retouchPrompt: "" }), /指令/);
  assert.deepEqual(build(settings).body, { prompt: "雨后山林", size: "1216*832" });
});
