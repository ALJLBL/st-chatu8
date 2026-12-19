// WaveSpeed v3. Keep authentication on the API origin, never on the output CDN.
const api = "https://api.wavespeed.ai/api/v3/";
const terminalErrors = new Set(["failed", "cancelled", "canceled", "timeout", "deleted"]);

export const waveSpeedDefaults = {
  wavespeedModel: "wavespeed-ai/z-image/turbo",
  wavespeedEditModel: "",
  wavespeedEditField: "auto",
  wavespeedEditExtra: "",
  wavespeedAspectRatio: "auto",
  wavespeedResolution: "default",
  wavespeedWidth: "1024",
  wavespeedHeight: "1024",
  wavespeedSendSize: "true",
  wavespeedUsePromptSize: "false",
  wavespeedProxy: "false",
  wavespeedPrefix: "",
  wavespeedSuffix: "",
  wavespeedExtra: "",
  wavespeedTimeout: "300"
};

const validModel = /^[\w-][\w.-]*(\/[\w-][\w.-]*)+$/;
const referenceFields = ["images", "image", "input_image", "input_images", "reference_image", "reference_images", "image_url", "image_urls"];

export function modelPath(value) {
  const path = (value || "").trim();
  const id = path.startsWith(api) ? path.slice(api.length) : path;
  return id === "wavespeed-ai/bytedance/seedream-v5.5" ? "bytedance/seedream-v5.5" : id;
}

// WaveSpeed exposes the OpenAPI request schema alongside each model ID.
export function classifyWaveSpeedModels(data) {
  const models = Array.isArray(data) ? data : data?.models;
  if (!Array.isArray(models)) throw new Error("无法识别 WaveSpeed 模型目录");
  const generation = new Map();
  const editing = new Map();
  for (const entry of models) {
    if (typeof entry?.model_id !== "string") continue;
    const id = modelPath(entry.model_id);
    if (!validModel.test(id)) continue;
    const type = String(entry.type || "").toLowerCase().replaceAll("_", "-");
    const schema = entry.api_schema?.api_schemas?.[0]?.request_schema;
    const props = schema?.properties;
    const required = Array.isArray(schema?.required) ? schema.required : [];
    if (/video|audio|speech|3d|to-text/.test(type) || (!type && /video|audio|speech|3d/.test(id))) continue;
    const known = props && Object.keys(props).length > 0;
    if (known && !props.prompt) continue;
    const field = referenceFields.find(key => props?.[key] && required.includes(key))
      || referenceFields.find(key => props?.[key]);
    const editType = /image-to-image|image-edit|image2image|img2img|inpaint/.test(type);
    const textType = /text-to-image|text2image|txt2img/.test(type);
    if (!editType && !textType && type && !type.includes("image")) continue;
    const info = { id, name: entry.name || id, dimensions: known ? sizeCapabilities(props) : undefined };
    if (field || (!known && (editType || /[/-]edit($|[/-])/.test(id)))) {
      const array = props?.[field]?.type === "array" || (!props?.[field]?.type && field?.endsWith("s"));
      editing.set(id, { ...info, field, array });
    }
    const genericImage = !field && !editing.has(id) && (known || type === "image");
    if (!editType && !required.includes(field) && (textType || genericImage)) {
      generation.set(id, info);
    }
  }
  if (!generation.size && !editing.size) throw new Error("未检测到可用图像模型，请检查接口或手填模型路径");
  return { generation, editing };
}

export async function fetchWaveSpeedModels(key, signal, proxyHeaders) {
  const { query } = waveSpeedClient(key, signal, proxyHeaders);
  return classifyWaveSpeedModels(await query("models"));
}

// The v3 quickstart uses size for Z-Image. Other models expose different
// request fields. Save only the relevant part of the schema for offline use.
function sizeCapabilities(props) {
  if (props.size) return { mode: "size", values: props.size.enum, ratios: props.aspect_ratio ? props.aspect_ratio.enum || [] : null };
  if (props.width && props.height) return { mode: "pixels" };
  if (props.aspect_ratio || props.resolution) {
    return {
      mode: "ratio",
      ratios: props.aspect_ratio ? props.aspect_ratio.enum || [] : null,
      resolutions: props.resolution?.enum
    };
  }
  return { mode: "none" };
}

const seedream55 = {
  mode: "ratio",
  ratios: ["1:1", "1:2", "2:1", "1:3", "3:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "9:21", "21:9"],
  resolutions: ["1k", "1.5k", "2k", "3k"]
};

function nearest(values, distance) {
  let best;
  let minimum = Infinity;
  for (const value of values || []) {
    const score = distance(value);
    if (score < minimum) {
      minimum = score;
      best = value;
    }
  }
  return best;
}

function aspectRatio(width, height, ratios) {
  if (ratios.length) {
    const closest = nearest(ratios, ratio => {
      const [w, h] = String(ratio).split(":").map(Number);
      return Math.abs(Math.log(width * h / (height * w)));
    });
    if (!closest) throw new Error("模型未提供可用比例，请关闭发送尺寸并填写附加参数");
    return closest;
  }
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return width / a + ":" + height / a;
}

function dimensionSpec(settings) {
  const model = modelPath(settings.wavespeedModel);
  const info = settings.wavespeedModelInfo?.id === model ? settings.wavespeedModelInfo : null;
  // The Seedream 5.5 endpoint uses tiers even when the saved catalog only has a size boolean.
  if (model === "bytedance/seedream-v5.5") return seedream55;
  if (info?.dimensions) return info.dimensions;
  return { mode: info?.size === false ? "none" : "size" };
}

export function waveSpeedRatios(settings) {
  const ratios = dimensionSpec(settings).ratios?.filter(value => /^\d+:\d+$/.test(value));
  return ratios?.length ? ratios : seedream55.ratios;
}

export function waveSpeedResolutions(settings) {
  return dimensionSpec(settings).resolutions || [];
}

export function waveSpeedSizeParams(settings, request = {}, promptSize = null, extra = {}) {
  if (String(settings.wavespeedSendSize) !== "true") return {};
  const spec = dimensionSpec(settings);
  const manual = request.width && request.height;
  const ratio = !manual && settings.wavespeedAspectRatio !== "auto" && settings.wavespeedAspectRatio;
  if (ratio && !waveSpeedRatios(settings).includes(ratio)) throw new Error("当前模型不支持所选比例，请重新选择");
  if (ratio && (spec.mode === "none" || (spec.mode === "ratio" && !spec.ratios))) {
    throw new Error("模型没有提供宽高比参数，请改用自动或关闭发送尺寸");
  }
  if (spec.mode === "none") return {};
  const auto = usePromptDimensions(settings) ? promptSize : null;
  let width = Number(request.width || auto?.[1] || settings.wavespeedWidth);
  let height = Number(request.height || auto?.[2] || settings.wavespeedHeight);
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("宽高必须为正整数");
  if (ratio && spec.ratios && spec.mode === "size") return { aspect_ratio: ratio };
  if (ratio && spec.mode !== "ratio") {
    // Preserve approximate pixel area for models that only take dimensions.
    const [w, h] = ratio.split(":").map(Number);
    const scale = Math.max(1, Math.round(Math.sqrt(width * height / (w * h))));
    width = scale * w;
    height = scale * h;
  }
  if (spec.mode === "pixels") return { width, height };
  if (spec.mode === "size") {
    const size = width + "*" + height;
    if (!spec.values?.length) return { size };
    const allowed = spec.values.find(value => String(value).replace(/[x×]/i, "*") === size);
    if (!allowed) throw new Error("模型不支持此尺寸，可选 " + spec.values.join("、"));
    return { size: allowed };
  }
  const params = {};
  if (spec.ratios) params.aspect_ratio = ratio || aspectRatio(width, height, spec.ratios);
  // Tiers affect billing. Never infer a higher tier from pixels.
  if (spec.resolutions?.length) {
    const selected = settings.wavespeedResolution;
    const tier = selected && selected !== "default" ? selected :
      extra.resolution ?? (spec === seedream55 ? "1k" : undefined);
    if (tier != null) {
      if (!spec.resolutions.includes(tier)) throw new Error("当前模型不支持此分辨率档位，请重新选择");
      params.resolution = tier;
    }
  }
  return params;
}

export function usePromptDimensions(settings) {
  return String(settings.aiAutonomousResolution) !== "false" &&
    String(settings.wavespeedUsePromptSize) === "true" &&
    (!settings.wavespeedAspectRatio || settings.wavespeedAspectRatio === "auto");
}

export function buildWaveSpeedRequest(settings, request, expandPrompt) {
  const edit = !!request.retouchImage || request.change?.includes("{修图}");
  const model = modelPath(edit ? settings.wavespeedEditModel : settings.wavespeedModel);
  if (request.isVideo || request.videoImage || /\{(视频|ComfyUI局部重绘)\}/.test(request.change)) {
    throw new Error("WaveSpeed 当前模式仅支持文生图和修图");
  }
  if (edit && !model) throw new Error("请先在 WaveSpeed 设置中选择修图模型");
  if (!validModel.test(model)) throw new Error("请填写有效的 WaveSpeed 模型路径");
  let text = edit ? request.retouchPrompt?.trim() : request.change?.trim() || request.prompt?.trim() || "";
  if (!text) throw new Error(edit ? "请输入修图指令" : "请输入生图提示词");
  const size = !edit && text.match(/[,，]?\s*(\d{2,5})[xX×*](\d{2,5})\s*$/);
  if (size) text = text.slice(0, size.index).trim();
  if (!text) throw new Error("请输入生图提示词");
  const prompt = [settings.wavespeedPrefix, expandPrompt(text), settings.wavespeedSuffix]
    .map(part => part?.trim()).filter(Boolean).join(" ");
  let extra;
  try {
    const raw = edit ? settings.wavespeedEditExtra : settings.wavespeedExtra;
    extra = JSON.parse(raw?.trim() || "{}");
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error();
  } catch {
    throw new Error("WaveSpeed 附加参数必须是有效的 JSON 对象");
  }
  const body = { ...extra, prompt };
  if (edit) {
    const source = request.retouchImage;
    if (!source) throw new Error("修图需要一张参考图");
    if (!/^(https:\/\/|data:image\/[\w.+-]+;base64,)/i.test(source)) throw new Error("参考图须为 HTTPS 地址或图片数据");
    const info = settings.wavespeedEditModelInfo;
    const matched = info?.id === model ? info : null;
    const override = settings.wavespeedEditField;
    const auto = !override || override === "auto";
    const field = auto ? matched?.field || "images" : override;
    if (!referenceFields.includes(field)) throw new Error("无法识别修图模型的参考图参数");
    const array = auto && matched?.field ? matched.array : field.endsWith("s");
    body[field] = array ? [source] : source;
  } else {
    const dimensions = waveSpeedSizeParams(settings, request, size, extra);
    if (dimensions.aspect_ratio) delete body.size;
    if (dimensions.size || dimensions.width) delete body.aspect_ratio;
    Object.assign(body, dimensions);
  }
  return { model, body };
}

function waitForPoll(signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 2000);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function waveSpeedClient(key, signal, proxyHeaders) {
  if (!key) throw new Error("请在 WaveSpeed 设置中填写 API Key");
  async function send(url, options) {
    const target = proxyHeaders ? "/proxy/" + encodeURIComponent(url) : url;
    try {
      return await fetch(target, { ...options, signal, cache: "no-store", redirect: "error" });
    } catch (error) {
      signal.throwIfAborted();
      if (url === api + "models") throw new Error("模型检测失败，请检查网络或酒馆代理");
      throw new Error("WaveSpeed 网络请求失败，请检查网络或跨域代理。重新提交前请检查任务记录。", { cause: error });
    }
  }
  async function query(path, payload) {
    const response = await send(api + path, {
      headers: { ...proxyHeaders, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      method: payload ? "POST" : "GET",
      body: payload ? JSON.stringify(payload) : undefined
    });
    const result = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (!response.ok || !result?.data || (result.code != null && Number(result.code) !== 200)) {
      throw new Error("WaveSpeed " + (result?.code || response.status) + " " +
        (result?.message || result?.error || "请求失败，请检查密钥、模型路径与代理设置"));
    }
    const data = result.data;
    if (terminalErrors.has(data.status)) throw new Error(data.error || "WaveSpeed 任务状态 " + data.status);
    return data;
  }

  return { query, send };
}

export async function runWaveSpeed({ model, body }, key, signal, proxyHeaders) {
  const { query, send } = waveSpeedClient(key, signal, proxyHeaders);
  // A retried POST can create a second billable prediction.
  let data = await query(model, body);
  const id = data.id;
  while (data.status !== "completed" && !data.outputs?.length) {
    if (!id) throw new Error("WaveSpeed 未返回任务 ID");
    await waitForPoll(signal);
    data = await query("predictions/" + encodeURIComponent(id) + "/result");
  }
  const output = Array.isArray(data.outputs) && data.outputs[0];
  if (typeof output !== "string" || !output) throw new Error("WaveSpeed 未返回图片");
  if (/^data:image\/(png|jpe?g|webp|gif|avif);base64,/i.test(output)) return output;
  let blob;
  if (/^https:\/\//i.test(output)) {
    const response = await send(output, { headers: proxyHeaders || {} });
    if (!response.ok) throw new Error("WaveSpeed 图片下载失败 HTTP " + response.status);
    blob = await response.blob();
  } else if (body.enable_base64_output && /^[a-zA-Z0-9+/]+=*$/.test(output)) {
    blob = new Blob([Uint8Array.from(atob(output), char => char.charCodeAt(0))]);
  } else {
    throw new Error("WaveSpeed 返回的图片地址无效");
  }
  // SillyTavern's CORS proxy streams the body without the upstream Content-Type.
  if (blob.type && blob.type !== "application/octet-stream") {
    if (!/^image\/(png|jpe?g|webp|gif|avif)$/i.test(blob.type)) throw new Error("下载内容不是支持的图片格式");
    return blob;
  }
  const header = String.fromCharCode(...new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
  const type = header.startsWith("\x89PNG") ? "png"
    : header.startsWith("\xff\xd8\xff") ? "jpeg"
    : header.startsWith("GIF8") ? "gif"
    : header.endsWith("WEBP") ? "webp"
    : header.endsWith("ftypavif") ? "avif" : null;
  if (!type) throw new Error("无法识别 WaveSpeed 返回的图片格式");
  return blob.slice(0, blob.size, "image/" + type);
}
