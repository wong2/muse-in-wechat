# muse-in-wechat

在微信 Clawbot 中与 Muse 文字或图片对话，无需公网服务器。

## 使用

安装 [Bun](https://bun.sh) 后：

```sh
bun install
bun start
```

`bun start` 会依次检查 Muse 和微信的绑定，未绑定时引导完成，然后启动。按 `Ctrl+C` 退出。

## 连接恢复

**如果微信提示 Muse 正在休眠，请打开 Muse App，等几秒再重发提示未发送的那条消息。** 虚拟机休眠时，查询设备可用的虚拟机仍可成功，但 WebSocket 握手可能持续返回 HTTP 502。桥接会尝试[官方 SDK 的唤醒接口](https://github.com/facebookincubator/muse-gadget-sdk/pull/715)。如果只有 `/vm/wake` 返回 401 或 403，说明这次唤醒被拒，不能据此判定配对失效。

微信监听和 Muse 连接同时启动。首次连接失败、订阅出错或结束后，桥接重新获取凭据并连接，依次等待 2、4、8、16、32、60 秒，之后保持 60 秒。订阅稳定至少 30 秒后重置退避。收到微信消息时可提前重连，最多等待 8 秒，订阅就绪后才发送。提示未发送的消息不会在后台补发，已提交但未确认的消息也不会自动重发。断线期间的回复可在 Muse App 查看。

唤醒和重连分别计时。握手返回 502、503、504，或 Bun 无法报告握手状态码但 Muse 明确返回 `SUSPENDED` 时，桥接会请求唤醒。两次唤醒至少间隔 30 秒，遇到限流会延长等待，返回 401、403、404 后暂停唤醒 10 分钟，期间仍会重连。终端用 UTC 时间和进程号记录收发、重连和唤醒结果，普通日志不含消息正文。

## 配对与消息

首次 Muse 配对需要 macOS、蓝牙权限和 Xcode Command Line Tools：

1. 在 https://gadgets.muse.ai/settings/sdk-tokens 获取 SDK Token，按提示粘贴（或通过 `MUSE_SDK_TOKEN` 环境变量提供）。
2. 在 Muse 手机 App 的 **Settings > Devices** 中开启 **Developer mode**，选择 **Add Device**。
3. 选择终端显示的 `MuseGadgetXXXXXX` 设备并确认；Wi-Fi 选择 **Use current connection**。

微信绑定时在终端扫描二维码即可。可通过 `MUSE_SESSION_ID` 指定已有的 Muse 侧会话，默认主会话。

支持文字、图片（可附带说明）和一个微信会话。JPEG、PNG、GIF、WebP 在不超过 2 MiB 时直接发送；超过此大小或为其他图片格式时，尝试用 macOS 的 `sips` 转换、压缩成 JPEG。包含文字、base64 图片和元数据的整个请求上限为 4 MiB。视频和文件会提示不支持。选项按钮转为圆圈编号，回复数字选择。

等待 Muse 回复时，每 10 秒续期微信“输入中”状态，同时继续接收后续消息。正文或文件、链接卡片发送结束后停止；浏览器进度等未知卡片不会结束等待。断线、请求发送失败、任务中断或等待审批时会清理对应等待；连续 10 分钟没有 Muse 回复活动也会停止显示，但不影响后续回复转发。回复按所选 Muse 会话判断，不保证与单条微信请求一一对应。使用 `weixin-agent-sdk` 0.7.0 原生的 `typingUntil` 接口保持输入状态；`MUSE_DEBUG=1` 时终端会记录等待与停止原因。

Muse 返回的网页链接和文件卡片会转为标题与 HTTP(S) 地址发送；链接、文件没有可用地址或遇到不支持的卡片、交互组件时，提示在 Muse App 查看，并在提示前显示其 `kind`（缺失时使用 `type`），例如 `【browser_task - 此内容请在 Muse App 中查看】`；没有类型信息时保留原提示。状态、心跳等后台事件不转发。回复通过微信 SDK 的 Markdown 模式发送，保留支持的格式和链接。

调试时，用 `MUSE_DEBUG=1 bun start` 启动。所有 Muse 订阅事件的完整 `payload` 和 `raw`（包括正文、卡片、资源及未知事件类型）会在任何过滤和转换之前逐条写入终端显示的 `logs/muse-events-*.jsonl`，每条附带接收时间，无需先收到微信消息。每次启动生成独立日志文件。日志包含会话内容，`logs/` 已被 Git 忽略；普通启动不记录。
