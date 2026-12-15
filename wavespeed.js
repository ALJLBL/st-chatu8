// WaveSpeed v3. Keep authentication on the API origin, never on the output CDN.
const api = "https://api.wavespeed.ai/api/v3/";
const terminalErrors = new Set(["failed", "cancelled", "canceled", "timeout", "deleted"]);

export const waveSpeedDefaults = {
  wavespeedModel: "wavespeed-ai/z-image/turbo",
  wavespeedWidth: "1024",
  wavespeedHeight: "1024",
  wavespeedSendSize: "true",
  wavespeedProxy: "false",
  wavespeedPrefix: "",
  wavespeedSuffix: "",
  wavespeedExtra: "",
  wavespeedTimeout: "300"
};

export function buildWaveSpeedRequest(settings, request, expandPrompt) {
  const model = settings.wavespeedModel.trim().replace(/^https:\/\/api\.wavespeed\.ai\/api\/v3\//, "");
  if (!/^[\w-][\w.-]*(\/[\w-][\w.-]*)+$/.test(model)) {
    throw new Error("请填写 WaveSpeed 模型路径，例如 wavespeed-ai/z-image/turbo");
  }
  if (request.isVideo || request.retouchImage || request.videoImage || /\{(视频|修图|ComfyUI局部重绘)\}/.test(request.change)) {
    throw new Error("WaveSpeed 当前模式仅支持文生图");
  }
  let text = request.change?.trim() || request.prompt?.trim() || "";
  const size = text.match(/[,，]?\s*(\d{2,5})[xX×](\d{2,5})\s*$/);
  if (size) text = text.slice(0, size.index).trim();
  if (!text) throw new Error("请输入生图提示词");
  const prompt = [settings.wavespeedPrefix, expandPrompt(text), settings.wavespeedSuffix]
    .map(part => part?.trim()).filter(Boolean).join(" ");
  let extra;
  try {
    extra = JSON.parse(settings.wavespeedExtra.trim() || "{}");
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error();
  } catch {
    throw new Error("WaveSpeed 附加参数必须是有效的 JSON 对象");
  }
  const body = { ...extra, prompt };
  if (String(settings.wavespeedSendSize) === "true") {
    const auto = String(settings.aiAutonomousResolution) === "false" ? null : size;
    const width = Number(request.width || auto?.[1] || settings.wavespeedWidth);
    const height = Number(request.height || auto?.[2] || settings.wavespeedHeight);
    if (![width, height].every(n => Number.isInteger(n) && n > 0)) throw new Error("宽高必须为正整数");
    body.size = width + "*" + height;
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

export async function runWaveSpeed({ model, body }, key, signal, proxyHeaders) {
  if (!key) throw new Error("请在 WaveSpeed 设置中填写 API Key");
  async function send(url, options) {
    const target = proxyHeaders ? "/proxy/" + encodeURIComponent(url) : url;
    try {
      return await fetch(target, { ...options, signal, cache: "no-store", redirect: "error" });
    } catch (error) {
      signal.throwIfAborted();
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
