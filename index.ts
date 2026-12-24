/**
 * muse-in-wechat — 在微信 Clawbot 中与 Muse 文字对话，无需公网服务器。
 *
 *   bun start   按需完成 Muse 配对与微信扫码绑定，然后启动；Ctrl+C 退出
 *
 * 复用同一 Muse 会话保留上下文；默认收到第一条微信消息后，
 * 转发所选会话全部新的助手回复；选项按钮转为编号列表，回复数字发送对应选项；
 * 图片随文字发给 Muse，超过客户端限制时自动压缩；Muse 断线自动重连，不自动重发。
 */

import { type ChatEvent, type ImageAttachment, MuseClient, MuseError, MuseHttpError, transcriptText } from "muse-client";
import { defaultCredentialsDirectory, loadCredentials, saveCredentials } from "muse-client/credentials";
import { type Agent, isLoggedIn, login, start } from "weixin-agent-sdk";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

const sessionId = process.env.MUSE_SESSION_ID || undefined;

const shutdown = new AbortController();
let loggingIntoWechat = false;
for (const name of ["SIGINT", "SIGTERM"] as const)
  process.once(name, () => {
    shutdown.abort();
    // 扫码登录期间立即退出进程，以终止其轮询。
    if (loggingIntoWechat) process.exit(name === "SIGINT" ? 130 : 143);
  });

const errorMessage = (error: unknown) => error instanceof Error ? error.message : "未知错误";
const runFile = promisify(execFile);

// 长回复按 2000 个字素簇分段，不切散 emoji。
function* chunks(text: string, size = 2000) {
  const chars = [...new Intl.Segmenter().segment(text)].map((part) => part.segment);
  for (let i = 0; i < chars.length; i += size) yield chars.slice(i, i + size).join("");
}

// ①–㊿；更多时退回普通编号。回复普通数字同样有效。
const CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳㉑㉒㉓㉔㉕㉖㉗㉘㉙㉚㉛㉜㉝㉞㉟㊱㊲㊳㊴㊵㊶㊷㊸㊹㊺㊻㊼㊽㊾㊿";
function optionMark(n: number) {
  return CIRCLED[n - 1] ?? `${n}.`;
}
function optionNumber(input: string) {
  const circled = CIRCLED.indexOf(input);
  if (circled >= 0) return circled + 1;
  return /^\d+$/.test(input) ? Number(input) : undefined;
}

// muse-client 0.4 支持单张图片最大 2 MiB，整个 JSON 请求最大 4 MiB。
// 超限或格式不受支持时用 sips 转成 JPEG。
const IMAGE_LIMIT = 2 * 1024 * 1024;
function imageFile(data: Uint8Array): Pick<ImageAttachment, "mimeType" | "filename"> | undefined {
  const ascii = (start: number, length: number) =>
    data.length >= start + length ? String.fromCharCode(...data.subarray(start, start + length)) : "";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { mimeType: "image/jpeg", filename: "wechat.jpg" };
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return { mimeType: "image/png", filename: "wechat.png" };
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return { mimeType: "image/gif", filename: "wechat.gif" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return { mimeType: "image/webp", filename: "wechat.webp" };
}

async function compressForMuse(filePath: string): Promise<Buffer | { error: string }> {
  const failed = { error: "无法转换或压缩这张图片，请换一张不超过 2 MiB 的 JPEG 或 PNG。" };
  let width = 0;
  let height = 0;
  try {
    const { stdout } = await runFile("sips", ["-g", "pixelWidth", "-g", "pixelHeight", filePath], { timeout: 20_000 });
    width = Number(stdout.match(/pixelWidth: (\d+)/)?.[1]);
    height = Number(stdout.match(/pixelHeight: (\d+)/)?.[1]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { error: "图片格式不受 Muse 支持或大小超过 2 MiB，当前系统没有 sips，无法自动转换或压缩。" };
    return failed;
  }
  if (!width || !height) return failed;

  const dir = await mkdtemp(join(tmpdir(), "muse-wechat-"));
  const out = join(dir, "wechat.jpg");
  try {
    // 先缩到长边 1600、质量 72，仍超限再逐步缩小。不放大原图。
    for (const [edge, quality] of [[1600, 72], [1280, 60], [1024, 50], [800, 40], [640, 30], [480, 22]] as const) {
      const args = ["-s", "format", "jpeg", "-s", "formatOptions", String(quality)];
      if (Math.max(width, height) > edge)
        args.push(width >= height ? "--resampleWidth" : "--resampleHeight", String(edge));
      args.push(filePath, "--out", out);
      await runFile("sips", args, { timeout: 20_000 });
      const data = await readFile(out);
      if (data.byteLength <= IMAGE_LIMIT && imageFile(data)) return data;
    }
    return { error: "图片压缩后仍然超过 Muse 的大小限制，这次没有发出去。" };
  } catch {
    return failed;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function loadWechatImage(filePath: string): Promise<ImageAttachment | { error: string }> {
  let data: Buffer;
  try {
    data = await readFile(filePath);
  } catch {
    return { error: "未能读取这张图片，请重新发送。" };
  }
  if (!data.byteLength) return { error: "这张图片是空的，请重新发送。" };
  const file = imageFile(data);
  if (file && data.byteLength <= IMAGE_LIMIT) return { data, ...file };
  const compressed = await compressForMuse(filePath);
  if (Buffer.isBuffer(compressed)) {
    console.log(`图片 ${data.byteLength} 字节，转换或压缩为 JPEG ${compressed.byteLength} 字节后发送。`);
    return { data: compressed, mimeType: "image/jpeg", filename: "wechat.jpg" };
  }
  return compressed;
}

async function isMuseBound() {
  try {
    await loadCredentials();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    return false;
  }
}

async function readSdkToken() {
  const token = process.env.MUSE_SDK_TOKEN?.trim();
  if (token) return token;
  try {
    return (await readFile(join(defaultCredentialsDirectory(), "sdk_token"), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  console.log("请在 https://gadgets.muse.ai/settings/sdk-tokens 获取 Muse SDK Token。");
  if (!process.stdin.isTTY) throw new Error("请在交互式终端运行 bun start，或通过 MUSE_SDK_TOKEN 环境变量提供 Token。");
  process.stdout.write("粘贴 Muse SDK Token（输入不显示），然后按回车：");
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const input = createInterface({ input: process.stdin, output: muted, terminal: true });
  input.on("SIGINT", () => shutdown.abort());
  try {
    return await input.question("", { signal: shutdown.signal });
  } finally {
    input.close();
    muted.end();
    process.stdout.write("\n");
  }
}

async function pairMuse() {
  if (process.platform !== "darwin") throw new Error("首次 Muse 配对需要在 macOS 上完成。");
  const { pairMacOS } = await import("muse-client/pairing");
  const sdkToken = await readSdkToken();
  console.log("请允许蓝牙访问，在 Muse 手机 App 的 Settings > Devices 中开启 Developer mode，再选择 Add Device。");
  console.log("选择接下来显示的 MuseGadget 设备并确认；Wi-Fi 选择 Use current connection。");
  await pairMacOS({ sdkToken, signal: shutdown.signal, onProgress: console.log });
}

async function bindWechat() {
  loggingIntoWechat = true;
  try { await login(); }
  finally { loggingIntoWechat = false; }
  if (!isLoggedIn()) throw new Error("微信绑定未完成，请重新运行 bun start。");
}

// 会话订阅中的回复不一定带 parent_message_id，不能按请求关联过滤。
class SessionReplies {
  private pending = new Map<string, string>();
  private sent = new Set<string>();

  resetStream() {
    this.pending.clear();
  }

  take(event: ChatEvent): string | undefined {
    const p = event.payload;
    const id = p.message_id ?? event.raw.message_id ?? p.id;
    if (typeof id !== "string" || !id || this.sent.has(id) || p.role === "user") return;
    if (typeof p.event_name === "string" && p.event_name !== "message.assistant") return;
    if (event.event === "delta.text_append" && typeof p.text === "string") {
      this.pending.set(id, (this.pending.get(id) ?? "") + p.text);
      return;
    }
    if (event.event !== "delta.message_done" && event.event !== "message.assistant") return;
    if (p.display_text_ready === false) return;
    const text = (typeof p.display_text === "string" ? p.display_text : "")
      || transcriptText(p.transcript, id)
      || (typeof p.content === "string" ? p.content : "")
      || this.pending.get(id) || "";
    this.pending.delete(id);
    if (!text.trim()) return;
    this.sent.add(id);
    if (this.sent.size > 2000) this.sent.delete(this.sent.values().next().value!);
    return text;
  }
}

// 异步订阅收到回复之前保持 SDK typing；不阻塞 chat，后续微信消息仍可进入。
class ReplyTyping {
  private pending = new Set<() => void>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  private log(message: string) {
    if (process.env.MUSE_DEBUG === "1") console.log(`[${new Date().toISOString()}] typing ${message}`);
  }

  begin() {
    let resolve!: () => void;
    const until = new Promise<void>((done) => { resolve = done; });
    const finish = () => {
      if (!this.pending.delete(finish)) return;
      resolve();
      if (!this.pending.size) {
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        this.log("停止");
      }
    };
    this.pending.add(finish);
    this.touch();
    this.log(`等待 Muse 回复（${this.pending.size} 条请求）`);
    return { until, finish };
  }

  // 回复发送期间收到的新请求不属于这次回复，不能被旧回复取消 typing。
  capture() {
    const waiting = [...this.pending];
    return () => { for (const finish of waiting) finish(); };
  }

  stop(reason: string) {
    if (this.pending.size) this.log(reason);
    this.capture()();
  }

  private touch() {
    if (!this.pending.size) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      console.warn("Muse 已连续 10 分钟没有回复活动，停止微信输入中状态；后续回复仍会正常转发。");
      this.stop("等待超时");
    }, 10 * 60_000);
    this.idleTimer.unref();
  }

  observe(event: ChatEvent) {
    const p = event.payload;
    if (p.role === "user" || p.is_thread === true) return;
    if (event.event === "task.status" && p.agent_id && p.agent_id === p.root_agent_id
      && ["interrupted", "errored", "not_found", "pending_user_confirmation"].includes(textValue(p.status))) {
      this.stop(`Muse 任务状态：${p.status}`);
    } else if (event.event === "agent.status" && p.activity_code === "needs_approval") {
      this.stop("Muse 正在等待审批");
    } else if (["delta.message_start", "delta.text_append", "delta.message_done"].includes(event.event)
      || (event.event === "agent.status" && ["working", "responding", "compacting"].includes(textValue(p.activity_code)))
      || (event.event === "task.status" && p.status === "waiting_for_subagents")) {
      this.touch();
    }
  }
}

interface RenderedReply {
  text: string;
  options: string[];
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
const textValue = (value: unknown) => typeof value === "string" ? value.trim() : "";

function museAppNotice(content: Record<string, unknown> | undefined, contentType = "内容") {
  const kind = textValue(content?.kind) || textValue(content?.type);
  return `【${kind ? `${kind} - ` : ""}此${contentType}请在 Muse App 中查看】`;
}

function webUrl(value: unknown): string | undefined {
  const candidate = textValue(value);
  if (!/^https?:\/\//i.test(candidate) || /\s/.test(candidate)) return;
  try {
    new URL(candidate);
    return candidate;
  } catch { return; }
}

// 卡片是独立的 presentation 事件；未知类型提示去 Muse 查看，不静默丢弃。
class PresentationReplies {
  private sent = new Set<string>();

  take(event: ChatEvent): string | undefined {
    if (event.event !== "delta.presentation" || event.payload.role === "user") return;
    const p = event.payload;
    const id = textValue(p.id) || textValue(p.message_id);
    if (!id || this.sent.has(id)) return;

    const data = record(p.data);
    const file = record(data?.file);
    const url = p.kind === "external_link"
      ? webUrl(data?.url) || webUrl(p.fallback_text) || webUrl(data?.fallback_text)
      : p.kind === "file"
        ? webUrl(record(file?.variants)?.original) || webUrl(file?.path)
        : undefined;
    const label = textValue(p.display_text) || textValue(file?.label);
    const contentType = p.kind === "file" ? "文件" : p.kind === "external_link" ? "链接" : "内容";
    const reply = url
      ? (label && label !== url ? `${label}\n${url}` : url)
      : `${label ? `${label}\n` : ""}${museAppNotice(p, contentType)}`;

    this.sent.add(id);
    if (this.sent.size > 2000) this.sent.delete(this.sent.values().next().value!);
    return reply;
  }
}

// 按实际事件中的 kind=option / data.options 解析；不推测原生按钮提交协议。
class OptionWidgets {
  private widgets = new Map<string, { kind: string; options?: string[] }>();
  private selection: string[] = [];

  observe(event: ChatEvent) {
    if (!Array.isArray(event.payload.widgets)) return;
    for (const value of event.payload.widgets) {
      const widget = record(value);
      if (!widget || typeof widget.widget_id !== "string") continue;
      const options = record(widget.data)?.options;
      const validOptions = widget.kind === "option" && Array.isArray(options)
        && options.length > 0 && options.length <= 100
        && options.every((option): option is string => typeof option === "string" && !!option.trim());
      this.widgets.set(widget.widget_id, {
        kind: textValue(widget.kind) || textValue(widget.type),
        options: validOptions ? [...options] : undefined,
      });
      if (this.widgets.size > 256) this.widgets.delete(this.widgets.keys().next().value!);
    }
  }

  render(text: string): RenderedReply {
    const options: string[] = [];
    const rendered = new Map<string, string>();
    const result = text.replace(/\[\[hatch_widget:([^\]\s]+)\]\]/g, (_, id: string) => {
      if (rendered.has(id)) return rendered.get(id)!;
      const widget = this.widgets.get(id);
      const choices = widget?.options;
      if (!choices) return museAppNotice(widget, "交互内容");
      const list = choices.map((choice) => {
        options.push(choice);
        return `${optionMark(options.length)} ${choice.replace(/\s*\n\s*/g, " ")}`;
      }).join("\n");
      rendered.set(id, list);
      return list;
    });
    return {
      text: result,
      options,
    };
  }

  // 完整发送到微信后才启用，避免用户选择尚未成功送达的选项。
  activate(reply: RenderedReply) {
    this.selection = [...reply.options];
  }

  clearSelection() {
    this.selection = [];
  }

  resolve(text: string): { text: string } | { error: string } {
    const input = text.trim();
    const number = this.selection.length ? optionNumber(input) : undefined;
    if (number !== undefined) {
      const choice = this.selection[number - 1];
      if (choice === undefined) return { error: `请回复 1–${this.selection.length} 选择，或直接输入文字。` };
      this.clearSelection();
      return { text: choice };
    }
    // 输入自由文本或消费一次选择后，不再将之后的普通数字当作旧选项。
    this.clearSelection();
    return { text };
  }

  reset() {
    this.widgets.clear();
    this.clearSelection();
  }
}

const connectionLog = (message: string) => console.log(`[${new Date().toISOString()}] [PID ${process.pid}] Muse ${message}`);

interface MuseTarget {
  id: string;
  state: string;
  api: URL;
  headers: Headers;
}

// muse-client 0.4 丢弃了 vm_state。复用 SDK 刚刚成功的 /fetch_vms 请求，
// 选取同一个默认 VM，唤醒时沿用刷新后的设备凭据，不使用 VM 的 WebSocket token。
async function museTarget(response: Response, init?: RequestInit): Promise<MuseTarget | undefined> {
  const url = new URL(response.url);
  if (!response.ok || url.protocol !== "https:" || url.pathname !== "/fetch_vms") return;
  const list = record(await response.clone().json())?.vm_list;
  if (!Array.isArray(list)) return;
  const vm = record(list.find((item) => record(item)?.default === true) ?? list[0]);
  const id = textValue(vm?.vm_id);
  if (!id) return;
  return { id, state: textValue(vm?.vm_state), api: new URL("/vm/wake", url), headers: new Headers(init?.headers) };
}

function retryAfterSeconds(headers: Headers) {
  const value = headers.get("retry-after")?.trim();
  if (!value) return;
  if (/^\d+$/.test(value)) return Number(value);
  const at = Date.parse(value);
  const date = Date.parse(headers.get("date") ?? "");
  if (Number.isFinite(at)) return (at - (Number.isFinite(date) ? date : Date.now())) / 1000;
}

class MuseRecovery {
  suspended = false;
  waking = false;
  private nextWake = 0;
  private limitedWait = 0;

  async connect() {
    let target: MuseTarget | undefined;
    const observeVM = async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      target = await museTarget(response, args[1]);
      return response;
    };
    try {
      const client = await MuseClient.connect({
        credentials: await loadCredentials(),
        onCredentials: (credentials) => saveCredentials(credentials),
        onWarning: console.warn,
        fetch: Object.assign(observeVM, { preconnect: fetch.preconnect }),
      });
      this.suspended = this.waking = false;
      return client;
    } catch (error) {
      // Bun 内置 ws 不支持 unexpected-response，握手失败时只能依据实际 VM 状态判断。
      const unreachable = error instanceof MuseHttpError && error.endpoint === "/v1/noise"
        && [502, 503, 504].includes(error.status);
      const handshakeFailed = error instanceof MuseError && error.message === "Muse WebSocket connection failed";
      this.suspended = target?.state === "SUSPENDED" && (handshakeFailed || unreachable);
      if (target && (this.suspended || unreachable)) void this.wake(target);
      throw error;
    }
  }

  // 参照官方 Linux Service._start_wake。唤醒与连接退避并行，唤醒被拒不代表配对已失效。
  private async wake(target: MuseTarget) {
    if (shutdown.signal.aborted || performance.now() < this.nextWake) return;
    this.nextWake = performance.now() + 30_000;
    this.waking = true;
    try {
      const response = await fetch(target.api, {
        method: "POST", headers: target.headers, body: JSON.stringify({ vm_id: target.id }),
        redirect: "error", signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(10_000)]),
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok) this.waking = false;
      const { status } = response;
      const after = retryAfterSeconds(response.headers);
      if (status === 429 || (status === 503 && after !== undefined)) {
        if (after === undefined) this.limitedWait = Math.min((this.limitedWait || 30) * 2, 3600);
        const wait = Math.min(Math.max(after ?? this.limitedWait, 30), 3600);
        this.nextWake = performance.now() + wait * 1000;
        connectionLog(`虚拟机唤醒受限（HTTP ${status}），至少 ${Math.ceil(wait)} 秒后才能再次请求唤醒。`);
      } else if ([401, 403, 404].includes(status)) {
        this.limitedWait = 0;
        this.nextWake = performance.now() + 600_000;
        connectionLog(`设备无法唤醒虚拟机（HTTP ${status}），请打开 Muse App。10 分钟内不再请求唤醒，仍会自动重连。`);
      } else {
        if (response.ok) this.limitedWait = 0;
        connectionLog(`虚拟机唤醒请求返回 HTTP ${status}，将继续重连。`);
      }
    } catch {
      this.waking = false;
      if (!shutdown.signal.aborted) connectionLog("虚拟机唤醒请求失败，将继续重连。");
    }
  }
}

async function run() {
  let eventLog: string | undefined;
  if (process.env.MUSE_DEBUG === "1") {
    const dir = join(import.meta.dirname, "logs");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    eventLog = join(dir, `muse-events-${Date.now()}-${process.pid}.jsonl`);
    await writeFile(eventLog, "", { flag: "wx", mode: 0o600 });
    console.log(`Muse 原始事件日志：${eventLog}`);
  }
  let client: MuseClient | undefined;
  let subscription: Awaited<ReturnType<MuseClient["subscribe"]>> | undefined;
  const replies = new SessionReplies();
  const presentations = new PresentationReplies();
  const widgets = new OptionWidgets();
  const typing = new ReplyTyping();
  // 微信 SDK 会按账号恢复上次的会话凭据。仅在明确开启时尝试主动推送。
  const forwardOnStart = process.env.MUSE_FORWARD_ON_START === "1";
  let active = forwardOnStart;
  let wechatId: string | undefined;   // 仅支持一个微信会话
  let bot!: ReturnType<typeof start>;
  let retryAttempt = 0;
  let subscribedAt = 0;
  const recovery = new MuseRecovery();
  let retryNow: (() => void) | undefined;
  let attemptDone = Promise.withResolvers<void>();
  let lastAttemptAt = -Infinity;

  const connect = async () => {
    // 每轮都重新获取 VM 和 bearer，连接生命周期参照官方 Linux Service.run。
    const c = await recovery.connect();
    // 建连期间也可能收到退出信号；先保存连接，以便关闭未完成的订阅。
    client = c;
    try {
      shutdown.signal.throwIfAborted();
      const events = await c.subscribe({ sessionId, signal: shutdown.signal });
      subscription = events;
      shutdown.signal.throwIfAborted();
      subscribedAt = performance.now();
    } catch (error) {
      disconnect();
      throw error;
    }
  };
  const disconnect = () => {
    typing.stop("Muse 连接中断或退出");
    widgets.reset();
    replies.resetStream();
    subscription?.close();
    subscription = undefined;
    client?.close();
    client = undefined;
  };
  const restore = async () => {
    while (!shutdown.signal.aborted) {
      try {
        if (retryAttempt > 0) {
          // 官方 service.py 的 Backoff：2、4、8、16、32、60 秒，封顶后持续重试。
          const waitMs = Math.min(2000 * 2 ** Math.min(retryAttempt - 1, 5), 60_000);
          connectionLog(`连接将在 ${waitMs / 1000} 秒后重试（第 ${retryAttempt} 次）。`);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, waitMs);
            retryNow = () => { clearTimeout(timer); resolve(); };
          });
          retryNow = undefined;
          if (shutdown.signal.aborted) return;
        }
        lastAttemptAt = performance.now();
        await connect();
        connectionLog("连接成功，已开始接收回复。");
        return;
      } catch (error) {
        if (shutdown.signal.aborted) return;
        retryAttempt++;
        const reason = recovery.suspended ? "虚拟机处于休眠状态（SUSPENDED），" : "";
        connectionLog(`连接失败：${reason}${errorMessage(error)}`);
      } finally {
        attemptDone.resolve();
        attemptDone = Promise.withResolvers<void>();
      }
    }
  };

  // 仅提前结束退避。建连、凭据刷新和订阅始终由同一个 restore 循环串行执行。
  const waitForConnection = async () => {
    if (client && subscription) return;
    // 微信 SDK 串行处理消息。最多等 8 秒，只在唤醒过程中多等几轮，超时不补发。
    const timeout = delay(8_000, false, { ref: false });
    do {
      const retry = retryNow;
      const timer = retry && setTimeout(() => {
        connectionLog("收到微信消息，提前重试连接。");
        retry();
      }, Math.max(0, lastAttemptAt + 2_000 - performance.now()));
      const completed = await Promise.race([attemptDone.promise.then(() => true), timeout]);
      clearTimeout(timer);
      if (!completed) return;
    } while (recovery.suspended && recovery.waking && !shutdown.signal.aborted);
  };
  const unsent = () => ({ text: recovery.suspended
    ? "Muse 正在休眠，这条消息尚未发送。请打开 Muse App 唤醒，等几秒再重发。"
    : "Muse 正在恢复连接或订阅，消息尚未发送，请稍后重发。" });

  const agent: Agent = {
    async chat(request) {
      const text = request.text.trim();
      const media = request.media;
      if (media && media.type !== "image") return { text: "Muse 暂只支持文字和图片，请将其他附件转成文字后发送。" };
      if (!media && !text) return { text: "请发送文字或图片。" };
      if (wechatId && wechatId !== request.conversationId)
        return { text: "此桥接仅支持一个微信会话。" };
      wechatId = request.conversationId;
      if (!media && text === "/help") return { text:
        "直接发送文字或图片即可和 Muse 对话，可附带说明；过大的图片会自动压缩。选项列表可回复数字选择，会发送对应选项文字。收到消息后，同步所选 Muse 会话中的全部新回复（包括其他客户端触发的回复）。重启会保留 Muse 的会话上下文。" };
      if (shutdown.signal.aborted) return {};
      connectionLog("收到微信消息。");
      active = true;
      await waitForConnection();
      if (shutdown.signal.aborted) return {};
      const c = client;
      if (!c || !subscription) return unsent();
      let message = text;
      let images: ImageAttachment[] | undefined;
      if (media) {
        const image = await loadWechatImage(media.filePath);
        if ("error" in image) return { text: image.error };
        images = [image];
      } else {
        const input = widgets.resolve(request.text);
        if ("error" in input) return { text: input.error };
        message = input.text;
      }
      // 图片读取、转换期间可能发生断流；订阅恢复前不接受新的请求。
      if (shutdown.signal.aborted) return {};
      if (c !== client || !subscription) return unsent();
      const waiting = typing.begin();
      try {
        await c.sendMessage(message, { images, sessionId, signal: shutdown.signal });
        return { typingUntil: waiting.until }; // SDK 继续续期 typing，但不阻塞收消息。
      } catch (error) {
        waiting.finish();
        if (shutdown.signal.aborted) return {};
        console.error("Muse 消息发送失败：", errorMessage(error));
        if (error instanceof MuseError && error.message.includes("too large"))
          return { text: "消息总大小超过 Muse 的限制，这次没有发出去。请缩短文字或换一张较小的图片。" };
        return { text: "未能确认 Muse 是否收到消息，请在 Muse 查看本次请求。为避免重复执行，没有自动重发。" };
      }
    },
    clearSession() {
      // 微信 SDK 会拦截 /clear；不能假装清除了 Muse 历史。
      throw new Error("Muse SDK 不支持清除会话；请在 Muse 中管理会话。");
    },
  };

  shutdown.signal.addEventListener("abort", () => {
    retryNow?.();
    attemptDone.resolve();
    disconnect();
  }, { once: true });
  const watching = (async () => {
    await restore();
    while (!shutdown.signal.aborted) {
      try {
        for await (const event of subscription!) {
          if (shutdown.signal.aborted) return;
          // 在任何正文/卡片过滤之前记录完整事件，包含 payload 和 raw。
          if (eventLog) {
            try {
              await appendFile(eventLog, JSON.stringify({ receivedAt: new Date().toISOString(), event }) + "\n");
            } catch (error) {
              console.error("Muse 事件日志写入失败，已停止记录：", errorMessage(error));
              eventLog = undefined;
            }
          }
          if (event.event === "service.notice" && event.payload.code === 1012)
            connectionLog("服务端正在更新重启；订阅中断后将自动恢复。");
          typing.observe(event);
          widgets.observe(event);
          const text = presentations.take(event) ?? replies.take(event);
          if (!text || !active) continue;
          const isPresentation = event.event === "delta.presentation";
          // 浏览器进度等未知卡片不是最终回复；正文或可交付的文件/链接才结束等待。
          const finishTyping = !isPresentation || ["file", "external_link"].includes(textValue(event.payload.kind))
            ? typing.capture() : undefined;
          const reply = isPresentation ? { text, options: [] } : widgets.render(text);
          // 独立链接卡片不覆盖正文中的选项，用户仍可回复数字选择。
          if (!isPresentation) widgets.clearSelection();
          try {
            for (const part of chunks(reply.text)) {
              if (shutdown.signal.aborted) return;
              await bot.sendMessage(part);
            }
            connectionLog("已向微信转发一条会话回复。");
            if (!shutdown.signal.aborted && !isPresentation) widgets.activate(reply);
          } catch (error) {
            console.error("微信回复发送失败，请在 Muse 查看原回复：", errorMessage(error));
          } finally {
            finishTyping?.();
          }
        }
      } catch (error) {
        if (shutdown.signal.aborted) return;
        connectionLog(`订阅中断：${errorMessage(error)}`);
      }
      if (shutdown.signal.aborted) return;
      // 官方服务以控制连接为边界；本桥接以长驻订阅为可用性边界。
      // 与其 HEALTHY_SESSION_S 一致，稳定至少 30 秒后才重置退避。
      if (performance.now() - subscribedAt >= 30_000) retryAttempt = 0;
      retryAttempt++;
      disconnect();
      connectionLog("订阅已结束，正在重建连接；中断期间的回复可能需要在 Muse 查看。");
      await restore();
    }
  })();
  watching.catch(() => {}); // 立即处理拒绝；退出时仍会等待订阅结束。
  try {
    bot = start(agent, { abortSignal: shutdown.signal, outputFormat: "markdown" });
    if (forwardOnStart)
      console.log("已启用启动即转发，请核对上方微信账号。若未收到新回复，请在 Clawbot 发一条消息刷新会话。Ctrl+C 退出。");
    else console.log("已启动。请在微信 Clawbot 发送文字；Ctrl+C 退出。");
    await bot.wait();
  } finally {
    shutdown.abort();
    disconnect();
    await watching;
  }
}

try {
  if (await isMuseBound()) console.log("Muse：已绑定。");
  else {
    console.log("Muse：未绑定，开始配对。");
    await pairMuse();
    shutdown.signal.throwIfAborted();
    await loadCredentials();
    console.log("Muse：绑定成功。");
  }
  shutdown.signal.throwIfAborted();
  if (isLoggedIn()) console.log("微信：已绑定。");
  else {
    console.log("微信：未绑定，请扫描接下来显示的二维码。");
    await bindWechat();
    console.log("微信：绑定成功。");
  }
  shutdown.signal.throwIfAborted();
  await run();
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error instanceof Error ? error.message : "启动失败");
    process.exitCode = 1;
  }
}
