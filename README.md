# Grok Web

通过 SSO 登录 Grok 网页订阅账号（`grok.com`），按订阅权限使用流式或非流式对话、Imagine 生图、改图和生视频。

从 1.0.2 直接升级即可。插件 ID 仍为 `grok`，沿用 `ext-accounts/grok` 中的账号、网页登录态和 `grok/*` 路由。

如需通过 Device OAuth 实时发现模型，或使用 `grok-imagine-video-1.5`，请另行安装官方插件 [Grok Build](https://github.com/prismgate-dev/prismgate-plugin-grok-build)（`prismgate-plugin-grok-build`）。

## 快速开始

1. 点击「一键网页登录」在独立窗口完成 Grok 登录并进入对话主页。
2. 在「模型能力」点击「刷新模型」，插件会查询 `/rest/models` 并**自动过滤当前账号不具备订阅权限的模型**（例如免费/基础档不会暴露需要 Heavy 订阅的 `grok-chat-heavy`）。
3. 在刷新后的模型列表中选择对话、Imagine 生图、改图或视频模型。

## 额度与限流说明

- Grok 对话额度按模式独立计算（如 `auto`、`fast` 等），无法直接推算图片或视频的剩余额度。
- Imagine 生图额度用尽后先尝试通过对话接口获取图片。仍未出图或视频请求遇到额度限制时，网关可切换到其他可用账号，仅冷却当前账号的对应模型 5 分钟。
- 普通对话限流时可切换账号，建议 1 分钟后重试。遇到 HTTP 403 权限拒绝时会触发模型目录刷新。
