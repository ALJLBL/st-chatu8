# WaveSpeed AI 文生图

本修改版基于 st-chatu8 3.2.6，保留原作者署名与 LICENSE，免费提供源码。新增 WaveSpeed 设置和 v3 文生图请求，原有渠道可继续使用。

## 安装与选择

- 手动安装时，将压缩包中的 `st-chatu8` 文件夹放在 SillyTavern 的 `public/scripts/extensions/third-party/` 下。已有同名扩展时，先备份，再更新原安装位置。请勿同时启用两份。上游自动更新可能会覆盖本修改。
- 重启酒馆并强制刷新页面。在智绘姬的「主要设置」里开启插件，选择「WaveSpeed AI」，再打开左侧同名页面。
- 填写 [API Key](https://wavespeed.ai/accesskey)。密钥保存在 SillyTavern 账号存储中，未加密。请仅在可信实例上使用，勿分享账号设置文件。无账号存储接口的旧版宿主只保留当前浏览器会话。
- 默认模型为 `wavespeed-ai/z-image/turbo`。也可按 [官方文档](https://wavespeed.ai/docs/) 更换接受 prompt 的文生图模型。按原有流程点击正文中的生图按钮即可提交付费请求。

## 参数与限制

- 宽高默认 1024 × 1024。启用「发送尺寸」后，以 `size` 字段发送如 `1216*832`。沿用插件的手动尺寸与 AI 自主分辨率设置。提示词末尾的 `1216x832` 不会进入画面描述。
- 不接受 size 的模型请关闭此选项。可在附加参数中填写模型支持的 JSON 对象，如 `{"aspect_ratio":"16:9"}`。最终 prompt 和开启的尺寸设置优先。不要在附加参数中填写密钥。
- 支持中文自然语言、角色服装调用和固定前后缀。仅支持文生图，取第一张结果。无需使用专用 LLM 预设。
- 直连需要浏览器能访问 api.wavespeed.ai 及返回图片的 CDN。若遇跨域限制，可使用已配置 enableCorsProxy 的可信酒馆代理。代理会处理密钥和提示词。
- 任务只提交一次，按任务 ID 查询结果。取消和超时会停止本地等待，无法保证停止云端计费。遇到网络错误先查 WaveSpeed 任务记录再决定是否重试。

## 本地测试

使用 Node.js 24 执行 `node --test tests/wavespeed.test.mjs`。测试使用模拟接口，不提交真实任务。
