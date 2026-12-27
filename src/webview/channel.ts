import * as vscode from "vscode";
import { createTranslator, effectiveLanguage, SUPPORTED_LANGUAGES } from "../dsh/i18n";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DshHub } from "../dsh/hub";
import { DshApiError } from "../dsh/apiClient";
import { isHiddenCommitSession } from "../dsh/commitMessage";
import { resolveWorktree } from "../dsh/worktree";
import { folderCwd } from "../dsh/participantSessions";
import {
  allCheckpointSummaries,
  checkpointSummaries,
  forkAfterPreview,
  gitHeadUriForFile,
  gitShowContent,
  loadRollbackRecord,
  rollbackFileDiff,
  rollbackPreview,
  scopedTurnFileDiff,
  scopedTurnStats,
} from "../dsh/rollback";
import type { PendingApproval, PendingQuestion, StoredEvent, StoredSession } from "../dsh/sessionStore";
import type { CommandExecutionView, PromptContentPart } from "../dsh/types";
import type { CordisRequestRun } from "../dsh/cordisTypes";

/** 宿主侧文案翻译(跟随 dsh.language 设置,配置变更即时生效)。 */
const t = createTranslator();

/**
 * 用文件魔数探测图片真实 MIME 类型。
 * rc.1 服务端按字节校验(IMAGE_TYPE_MISMATCH:"Declared image type does not match
 * its bytes"),按扩展名声明(如 .png 实为 JPEG、.bmp 映射成 png)会发送失败;
 * 这里与服务端一致的规则只接受 PNG / JPEG / GIF / WebP,其余返回 undefined。
 */
function detectImageMediaType(bytes: Uint8Array): string | undefined {
  const has = (offset: number, ...sig: number[]) => sig.every((v, i) => bytes[offset + i] === v);
  if (bytes.length >= 8 && has(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (bytes.length >= 3 && has(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (bytes.length >= 6 && has(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (bytes.length >= 12 && has(0, 0x52, 0x49, 0x46, 0x46) && has(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return undefined;
}

/**
 * 二进制/媒体扩展名:这些路径必须交给 VS Code 默认查看器(vscode.open),
 * 不能用 openTextDocument(会把二进制当文本打开:报错或满屏乱码)。
 * 判据只用扩展名,认不出来的一律按文本处理(与原行为一致,失败方向安全)。
 */
const BINARY_EXTENSIONS = new Set([
  // 图片
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "tif", "tiff", "avif", "heic", "psd",
  // 音视频
  "mp3", "wav", "flac", "ogg", "m4a", "aac", "mp4", "mov", "avi", "mkv", "webm",
  // 文档 / 压缩包 / 可执行文件 / 字体 / 数据库
  "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "war", "exe", "dll", "so", "dylib", "bin", "wasm",
  "class", "obj", "lib", "pdb", "node", "sqlite", "db", "woff", "woff2", "ttf", "otf", "eot",
]);

/** 该路径是否可按文本打开(未知扩展名视为文本)。 */
function isTextLikePath(path: string): boolean {
  const match = /\.([A-Za-z0-9]+)$/.exec(path.trim());
  if (!match) return true;
  return !BINARY_EXTENSIONS.has(match[1].toLowerCase());
}

/** 回退对比:自定义 URI scheme,由内容提供器按需执行 git show <commit>:<path> 供给 diff 左栏。 */const COMPARE_SCHEME = "dsh-git-old";
let compareProviderRegistered = false;
function ensureCompareProvider() {
  if (compareProviderRegistered) return;
  compareProviderRegistered = true;
  const provider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: async (uri: vscode.Uri): Promise<string> => {
      const query = new URLSearchParams(uri.query);
      const cwd = query.get("cwd") ?? "";
      const commit = query.get("commit") ?? "";
      const path = query.get("path") ?? "";
      return gitShowContent(cwd, commit, path);
    },
  };
  void vscode.workspace.registerTextDocumentContentProvider(COMPARE_SCHEME, provider);
}

/** 文件名清理:替换非法字符、压缩空白、去首尾符号并截断。 */
function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\- ]+|[.\- ]+$/g, "")
    .trim();
  return (cleaned || "plan").slice(0, 48);
}

/** 转义正则元字符(用于按名替换 @提及)。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 解析智能体定义文件的 front matter(行业约定:Claude Code / Codex / Copilot agents 同款)。
 * ---
 * name: xxx
 * description: xxx
 * ---
 * 正文
 * 无 front matter 时回退文件名。
 */
function parseAgentFrontMatter(raw: string, fallbackName: string): { name: string; description?: string; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { name: fallbackName, body: raw.trim() };
  const fields: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w.-]+)\s*:\s*(.*)$/);
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  const name = (fields.name ?? fallbackName).trim() || fallbackName;
  return {
    name,
    ...(fields.description ? { description: fields.description } : {}),
    body: raw.slice(m[0].length).trim(),
  };
}

/** 计划文件路径持久化键(globalState)。 */
const PLAN_FILES_KEY = "dsh.planFiles";
/** 上次会话记忆:工作区目录(规范化)→ sessionId(issue #21 第 5 条)。 */
const LAST_SESSION_KEY = "dsh.lastSessionByFolder";

/**
 * 聊天面板宿主抽象:同一个 ChatChannel 可挂在侧边栏 WebviewView 或编辑器区 WebviewPanel 上。
 */
export interface ChatSink {
  webview: vscode.Webview;
  onDidDispose: vscode.Event<void>;
  dispose(): void;
  /**
   * 平台 webview 预载失败回调(仅触发一次)。
   * VS Code 在 webview iframe 的预载页内注册 Service Worker 来加载本地资源
   * (src/vs/workbench/contrib/webview/browser/pre/index.html);冷启动时该注册
   * 常因平台竞态失败(InvalidStateError: Failed to register a ServiceWorker,
   * 上报于 microsoft/vscode#125993),此时扩展内容永远不会加载,前端也不会发送 "ready"。
   */
  onBootFailed?: () => void;
  /** 诊断日志(扩展输出通道)。 */
  log?: (line: string) => void;
}

/**
 * 聊天通道:会话存储的增量同步 + webview 消息处理 + HTML/CSP 装配。
 * 侧边栏视图与独立窗口共用这一份逻辑。
 */
export class ChatChannel {
  private disposables: vscode.Disposable[] = [];
  /** 会话 → 计划文本文件路径(写入工作区 .dsh/plans 或全局存储;随 globalState 持久化) */
  private planFiles = new Map<string, string>();
  /** 回合级 Git 回退:.dsh/rollback 文件监控器与去抖定时器 */
  private rollbackWatchers: vscode.Disposable[] = [];
  private rollbackRefreshTimers = new Map<string, NodeJS.Timeout>();
  /** 服务器在线状态(上升沿触发 full 重推,刷新会话级数据) */
  private lastServerUp = false;
  /** 前端是否已上报 "ready"(脚本尾部无条件发送);未就绪说明平台预载或 bundle 执行失败 */
  private booted = false;

  constructor(
    private readonly hub: DshHub,
    private readonly ctx: vscode.ExtensionContext,
    private readonly sink: ChatSink,
  ) {
    // 恢复上次会话的计划文件路径(重启 VS Code 后仍可重新打开)
    try {
      const saved = this.ctx.globalState.get<Record<string, string>>(PLAN_FILES_KEY);
      if (saved) for (const [sid, path] of Object.entries(saved)) this.planFiles.set(sid, path);
    } catch { /* 忽略损坏的持久化数据 */ }
    sink.webview.options = {
      ...sink.webview.options,
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.ctx.extensionUri, "dist"),
        vscode.Uri.joinPath(this.ctx.extensionUri, "media"),
      ],
    };
    sink.webview.html = this.html(sink.webview);
    sink.webview.onDidReceiveMessage((msg) => void this.onMessage(msg), undefined, this.disposables);
    // 0.2.2:宿主模型目录后台刷新 → 重推当前会话的模型胶囊(不打断正在进行的回合)
    const stopModelWatch = this.hub.onModelCatalogChanged(() => this.refreshCurrentModels());
    this.disposables.push({ dispose: stopModelWatch });
    // 平台 webview 预载守护:预载页的 Service Worker 注册失败(冷启动竞态,microsoft/vscode#125993)
    // 时内容帧不会被写入,前端永远收不到 "ready"。10 秒未就绪即调用宿主恢复钩子;
    // 正常机器上 bundle 是本地资源,ready 通常 1 秒内到达,不会误触。
    const bootWatchdog = setTimeout(() => {
      if (this.booted) return;
      this.log("[boot] 10 秒内未收到 webview ready —— 平台 webview 预载(Service Worker 注册)疑似失败");
      this.sink.onBootFailed?.();
    }, 10_000);
    this.disposables.push({ dispose: () => clearTimeout(bootWatchdog) });
    this.disposables.push(
      sink.onDidDispose(() => {
        for (const d of this.disposables) d.dispose();
        this.disposables = [];
      }),
    );

    const store = this.hub.store;
    const activeEditorSub = vscode.window.onDidChangeActiveTextEditor(() => this.postActiveFile());
    const configSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("dsh.language")) {
        this.post({ kind: "lang", lang: effectiveLanguage(), languagePref: this.languagePref() });
      }
      if (e.affectsConfiguration("dsh.agentConfigDirs")) {
        // 扫描目录开关变更:重新扫描并推送 + 同步开关状态到设置面板
        this.post({ kind: "agentDirs", value: this.agentDirsConfig() });
        void this.rescanAgentConfigs();
      }
    });
    this.disposables.push(
      // 激活文件推送:编辑器切换或视图创建时告知前端(默认附加)
      { dispose: () => activeEditorSub.dispose() },
      // 语言设置变更:通知前端重载界面
      { dispose: () => configSub.dispose() },
      // 工作区文件夹变更:通知前端(会话下拉按当前目录过滤)+ 对话隔离(切走其他目录的会话)
      {
        dispose: () =>
          vscode.workspace.onDidChangeWorkspaceFolders(() => {
            const path = this.workspaceFolder();
            this.post({ kind: "workspaceFolder", path });
            void this.clearCrossFolderSession(path);
          }),
      },
      { dispose: store.on("sessionsChanged", () => this.post({ kind: "sessions", sessions: this.serializeSessions() })) },
      { dispose: store.on("jobs", (sid: string, jobs: unknown) => this.post({ kind: "jobs", sessionId: sid, jobs })) },
      {
        dispose: store.on("queue", (sid: string, items: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "queue", sessionId: sid, items });
        }),
      },
      { dispose: store.on("workspaces", () => this.post({ kind: "workspaces", workspaces: this.serializeWorkspaces() })) },
      {
        dispose: store.on("sessionEvent", (sid: string, stored: StoredEvent) => {
          if (sid === store.currentSessionId) {
            this.post({ kind: "delta", sessionId: sid, events: [this.serializeEvent(stored)] });
          }
        }),
      },
      {
        // 0.1.5 的 assistant-stream 瞬态帧:逐 token 增量(不再作为会话事件下发)
        dispose: store.on("streamChunk", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "streamChunk", sessionId: sid, value });
        }),
      },
      {
        dispose: store.on("streamEnd", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "streamEnd", sessionId: sid, value });
        }),
      },
      {
        dispose: store.on("running", (sid: string, running: boolean) => {
          if (sid === store.currentSessionId) this.post({ kind: "running", sessionId: sid, running });
        }),
      },
      {
        dispose: store.on("approval", (approval: PendingApproval) => {
          if (approval.sessionId === store.currentSessionId) this.post({ kind: "approval", ...approval });
        }),
      },
      { dispose: store.on("approvalResolved", (approvalId: string) => this.post({ kind: "approvalResolved", approvalId })) },
      {
        dispose: store.on("question", (question: PendingQuestion) => {
          if (question.sessionId === store.currentSessionId) this.post({ kind: "question", ...question });
        }),
      },
      {
        dispose: store.on("question", (question: PendingQuestion) => {
          // 计划审批:在 VS Code 编辑器区打开计划文本窗口;后续计划更新原地替换内容
          for (const item of question.questions) {
            const intent = (item as { intent?: { kind?: string } }).intent;
            if (intent?.kind === "plan-review" && item.detail) {
              void this.updatePlanDocument(question.sessionId, item.detail);
              break;
            }
          }
        }),
      },
      {
        // 0.2.0 异步问答:限时提问挂上等待流,剩余等待时间推给卡片(等待到期后卡片保留可稍后作答)
        dispose: store.on("question", (question: PendingQuestion) => {
          if (!question.callId || question.timed !== true) return;
          const handle = this.hub.attachQuestionWait(question.frameRpcId);
          if (handle) this.questionWaits.set(question.frameRpcId, handle);
        }),
      },
      {
        dispose: store.on("questionCountdown", (frameRpcId: string, remainingMs: number) => {
          this.post({ kind: "questionCountdown", frameRpcId, remainingMs });
        }),
      },
      {
        dispose: store.on("questionCountdownExpired", (frameRpcId: string) => {
          this.questionWaits.delete(frameRpcId);
          this.post({ kind: "questionCountdown", frameRpcId, remainingMs: null });
        }),
      },
      {
        dispose: store.on("questionResolved", (frameRpcId: string) => {
          // 已作答/取消:关闭等待流,避免悬挂的倒计时
          this.questionWaits.get(frameRpcId)?.cancel();
          this.questionWaits.delete(frameRpcId);
        }),
      },
      { dispose: store.on("questionResolved", (frameRpcId: string) => this.post({ kind: "questionResolved", frameRpcId })) },
      {
        // Cordis 动态插件审批(网页端 Cordis 浮窗面板同款):
        // 审批请求推给当前会话的浮窗卡片;审批请求解决/插件变化时同步卡片状态
        dispose: this.hub.onRemoteEvent((event: string, args: unknown[]) => {
          if (event === "cordis/request-run") {
            const req = args[0] as { agentId?: string; requestId?: string };
            if (req && req.agentId === store.currentSessionId) {
              this.post({ kind: "cordisRequest", request: args[0] });
            }
          } else if (event === "cordis/request-run-resolved") {
            this.post({ kind: "cordisResolved", resolved: args[0] });
          } else if (event === "cordis/dynamic-retract" || event === "cordis/dynamic-package") {
            this.post({ kind: "cordisRefresh" });
          }
        }),
      },
      {
        dispose: store.on("goal", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "goal", sessionId: sid, value });
        }),
      },
      {
        dispose: store.on("context", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "context", sessionId: sid, value });
        }),
      },
      {
        // 上下文构成(0.1.5 contextBreakdown 投影:系统提示词/工具定义/对话消息)
        dispose: store.on("breakdown", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "breakdown", sessionId: sid, value });
        }),
      },
      {
        dispose: store.on("permissions", (sid: string, value: unknown) => {
          if (sid !== store.currentSessionId) return;
          // 投影只带当前值;选项始终以进程级目录为准(见 mergePermissions)
          this.post({ kind: "permissions", sessionId: sid, value: this.mergePermissions(sid, value) });
        }),
      },
      {
        dispose: store.on("stats", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "stats", sessionId: sid, value });
        }),
      },
      {
        dispose: store.on("todos", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "todos", sessionId: sid, value });
        }),
      },
      {
        // 0.2.1 会话工作目录:workingDirectory 投影 / working-directory/change 事件
        dispose: store.on("workingDirectory", (sid: string, cwd: string | null) => {
          if (sid === store.currentSessionId) this.post({ kind: "workingDirectory", sessionId: sid, cwd });
          // 目录变化(含 create_worktree 切进新工作树)后,工作树卡片与检查点记录都要刷新
          if (sid === store.currentSessionId) void this.postWorktree(sid);
          // 目录变化(含 create_worktree 切进新工作树)后,检查点记录换了位置,重读一次
          if (sid === store.currentSessionId) this.scheduleRollbackRefresh(sid);
        }),
      },
      {
        // 0.2.x 限时提问投影(active/settled):刷新或切换会话后仍能还原待答卡片
        dispose: store.on("userQuestions", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "userQuestions", sessionId: sid, value });
        }),
      },
      {
        // 计划模式投影(dsh-plan-mode):驱动模式芯片
        dispose: store.on("plan", (sid: string, value: unknown) => {
          if (sid === store.currentSessionId) this.post({ kind: "plan", sessionId: sid, value });
        }),
      },
      {
        // 逐消息反馈(0.1.7 feedback/message-put|delete 会话事件):推给当前会话的界面
        dispose: store.on("feedbackChanged", (sid: string) => {
          if (sid === store.currentSessionId) {
            this.post({ kind: "feedback", sessionId: sid, items: [...(store.feedback.get(sid)?.values() ?? [])] });
          }
        }),
      },
      {
        // 定时任务失效通知(0.1.7 schedule/changed):任务面板与回合任务摘要都需重读
        dispose: this.hub.onRemoteEvent((event: string) => {
          if (event === "schedule/changed") {
            this.post({ kind: "scheduleChanged" });
            if (this.schedulePanelOpen) void this.pushScheduleCatalog();
          }
        }),
      },
      {
        dispose: store.on("currentChanged", () => {
          void this.pushFullState();
        }),
      },
      {
        // follow 快照入库后重推全量:首次点开会话时快照常晚于 select 推送到达,
        // 若不重推,事件已合并但界面仍空白,需再次切换会话才可见
        dispose: this.hub.onFollowReady((sid: string) => {
          if (sid === store.currentSessionId) void this.pushFullState();
        }),
      },
      {
        // 服务器(重)连接:重推 full 状态,刷新模型/技能/智能体目录等会话级与工作区级数据
        // (服务器升级重启后思考强度下拉、@ 提及等随之恢复,无需手动切换会话)
        dispose: this.hub.onStatus((status) => {
          const up = status.serverUp;
          if (up && !this.lastServerUp) void this.pushFullState();
          this.lastServerUp = up;
          this.post({ kind: "status", status });
        }),
      },
      {
        dispose: () => {
          for (const w of this.rollbackWatchers) w.dispose();
          this.rollbackWatchers = [];
          for (const timer of this.rollbackRefreshTimers.values()) clearTimeout(timer);
          this.rollbackRefreshTimers.clear();
        },
      },
      {
        dispose: store.on("sessionEvent", (sid: string, stored: StoredEvent) => {
          // 新回合开始 = 服务端插件会写入新快照记录;去抖刷新让回退按钮及时出现
          if (stored.event.type === "turn/start" && sid === store.currentSessionId) {
            this.scheduleRollbackRefresh(sid);
          }
        }),
      },
      {
        // 0.1.7 子代理目录投影(subagentCatalog):取代已移除的 subagents/list 端点,
        // 投影变化即重推目录(新建/结束子代理时按钮徽标与列表实时更新)
        dispose: store.on("subagentCatalog", (sid: string) => {
          if (sid !== store.currentSessionId) return;
          this.post({ kind: "subagents", sessionId: sid, value: { entries: this.subagentEntries(sid), parentAvailable: true } });
        }),
      },
      {
        // 0.2.2-rc.2 继续生成资格(conversationContinuation)
        dispose: store.on("continuation", (sid: string, seq: number | null) => {
          if (sid !== store.currentSessionId) return;
          this.post({ kind: "continuation", sessionId: sid, seq });
        }),
      },
      {
        // 0.2.2-rc.2+ AgentTeam 按会话开关/任务板
        dispose: store.on("agentTeam", (sid: string, value: { enabled: boolean; tasks?: unknown[]; failure?: string }) => {
          if (sid !== store.currentSessionId) return;
          this.post({ kind: "agentTeam", sessionId: sid, value });
        }),
      },
      {
        // 0.1.7 逐消息反馈:会话就绪后拉一次 messageFeedback/list(老宿主无此端点时静默跳过)
        dispose: this.hub.onFollowReady((sid: string) => {
          // 权限目录(进程级)+ 投影基线:下拉选项来自目录,当前值来自投影
          void this.ensurePermissionCatalog().then(() => this.pushPermissions(sid));
          // 投影基线:follow 快照不带投影时补齐统计 / 待办 / 权限 / 上下文 / 子代理目录
          void this.hub.loadSessionProjections(sid).then((loaded) => {
            if (loaded && sid === store.currentSessionId) void this.pushFullState();
          });
          void this.hub
            .loadFeedback(sid)
            .then(() => {
              if (sid === store.currentSessionId) {
                this.post({ kind: "feedback", sessionId: sid, items: [...(store.feedback.get(sid)?.values() ?? [])] });
              }
            })
            .catch(() => {
              // 0.1.5- 及未启用该能力的宿主:不影响其它功能
            });
        }),
      },
    );

    this.setupRollbackWatchers();

    void this.ensureAndPush();
    this.postActiveFile();
  }

  private postActiveFile() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") {
      this.post({ kind: "activeFile", file: null });
      return;
    }
    this.post({
      kind: "activeFile",
      file: {
        path: editor.document.uri.fsPath,
        label: editor.document.uri.fsPath.replace(/\\/g, "/").split("/").pop() ?? editor.document.uri.fsPath,
        languageId: editor.document.languageId,
      },
    });
  }

  private async ensureAndPush() {
    await this.hub.ensureReady();
    // 权限目录是进程级的:启动时拉一次,拉回后重推当前会话 → 权限下拉一开始就有可选项
    void this.ensurePermissionCatalog().then(() => {
      const sid = this.hub.store.currentSessionId;
      if (sid) void this.pushPermissions(sid);
    });
    // 启动/激活时:不主动选中任何会话(下拉保持「— 选择会话 —」),仅清理跨目录残留选择
    await this.clearCrossFolderSession(this.workspaceFolder());
    if (await this.restoreOrCreateSession()) {
      await this.pushFullState();
      return;
    }
    const current = this.hub.store.currentSessionId;
    if (current) await this.hub.updateCurrentModel(current);
    await this.pushFullState();
  }

  /** 工作树信息缓存(按目录):目录不变时不重复跑 git。 */
  private worktreeCache = new Map<string, Awaited<ReturnType<typeof resolveWorktree>> | null>();

  /**
   * 解析并推送会话的 Git 工作树信息(分支 / 路径 / 是否 linked worktree)。
   * 只有 linked worktree 才在界面上出卡片;主检出与普通目录不打扰用户。
   */
  async postWorktree(sessionId: string | undefined): Promise<void> {
    const cwd = this.sessionCwd(sessionId);
    if (!sessionId || !cwd) {
      this.post({ kind: "worktree", sessionId: sessionId ?? "", info: null });
      return;
    }
    const cached = this.worktreeCache.get(cwd);
    if (cached !== undefined) {
      this.post({ kind: "worktree", sessionId, info: cached });
      return;
    }
    try {
      const info = (await resolveWorktree(cwd)) ?? null;
      this.worktreeCache.set(cwd, info);
      this.post({ kind: "worktree", sessionId, info });
    } catch (error) {
      this.post({ kind: "worktree", sessionId, info: null });
      this.log(`[worktree] ${String(error)}`);
    }
  }

  /**
   * 思考翻译能力变化:探测完成或宿主侧重新探测后,把可用性推给界面
   * (可用时思考行末出现「译」按钮;不可用时隐藏,不影响任何已渲染内容)。
   */
  postCotTranslation(): void {
    const cot = this.hub.cotTranslation;
    this.post({ kind: "cotTranslation", available: cot.available, targetLanguage: cot.targetLanguage });
  }

  /**
   * 回合级 Git 回退设置变化:通知界面立即显示/隐藏回退入口,并刷新当前会话的检查点状态。
   * (安装/移除服务端插件由扩展 activate 侧负责;这里只同步 webview 视图)
   */
  postRollbackSetting(): void {
    const enabled = vscode.workspace.getConfiguration("dsh").get<boolean>("installRollbackPlugin", false);
    this.post({ kind: "rollbackSetting", enabled });
    const current = this.hub.store.currentSessionId;
    if (current) void this.refreshRollback(current);
  }

  /** 账号接口要求的客户端元数据(版本 / 语言 / 时区)。 */
  private accountMeta() {
    return {
      version: this.ctx.extension.packageJSON.version as string,
      locale: effectiveLanguage(),
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    };
  }

  /** 登录回跳 origin:宿主只接受带显式端口的 loopback HTTP origin。 */
  private accountCallbackOrigin(): string {
    const url = new URL(this.hub.client.baseUrl);
    return `${url.protocol}//${url.host}`;
  }

  /** 已用系统浏览器打开过的登录尝试(防止 watch 重复弹窗)。 */
  private readonly openedSignInAttempts = new Set<string>();

  /**
   * 账号状态变化(account/watch):只推状态字段,资料与余额仍由 accountGet 拉取。
   * 界面收到后按「登录态变化」合并并自动补拉余额 —— 用户不用再点刷新。
   */
  postAccountState(view?: {
    status: "signed-out" | "credential-stored";
    links: { usageUrl: string; topUpUrl: string };
    attempt: null | { id: string; phase: string; authorizeUrl?: string; expiresAt?: number; errorCode?: string };
  }): void {
    const current = view ?? this.hub.accountView;
    if (!current) return;
    // startSignIn 先返回 initializing,authorizeUrl 往往随下一帧 watch 才到:
    // 谁先带来 URL 就由谁打开,且同一 attempt 只打开一次。
    const attempt = current.attempt;
    if (attempt?.authorizeUrl && attempt.id && !this.openedSignInAttempts.has(attempt.id)) {
      this.openedSignInAttempts.add(attempt.id);
      void vscode.env.openExternal(vscode.Uri.parse(attempt.authorizeUrl)).then(undefined, (error) => {
        this.log(`[account] openExternal failed: ${String(error)}`);
      });
    }
    this.post({
      kind: "accountState",
      available: true,
      signedIn: current.status === "credential-stored",
      links: current.links,
      attempt: current.attempt ?? null,
    });
  }

  /**
   * 输入区偏好(issue #21):发送快捷键、面板字体、产物列表默认折叠。
   * 从设置读取,init 时下发(设置变更后 VS Code 会重新解析 webview)。
   */
  private composerPrefs(): {
    sendKey: "enter" | "ctrl-enter" | "shift-enter";
    fontFamily: string;
    autoCollapseProducedFiles: boolean;
    historyKey: "edge" | "always" | "off";
    stepCollapse: "end" | "next" | "never";
  } {
    const cfg = vscode.workspace.getConfiguration("dsh");
    const raw = cfg.get<string>("sendKey");
    const sendKey = raw === "ctrl-enter" || raw === "shift-enter" ? raw : "enter";
    const rawHistory = cfg.get<string>("historyKey");
    const historyKey = rawHistory === "always" || rawHistory === "off" ? rawHistory : "edge";
    const rawSteps = cfg.get<string>("stepCollapse");
    const stepCollapse = rawSteps === "next" || rawSteps === "never" ? rawSteps : "end";
    return {
      sendKey,
      fontFamily: (cfg.get<string>("uiFontFamily") ?? "").trim(),
      autoCollapseProducedFiles: cfg.get<boolean>("autoCollapseProducedFiles") !== false,
      historyKey,
      stepCollapse,
    };
  }

  /**
   * 打开面板时自动选中会话(issue #21 第 5 条):
   * ① 记住上次会话(dsh.rememberLastSession)→ 恢复本工作区上次使用且仍存在的会话;
   * ② 否则若 dsh.newSessionOnStartup(默认开)→ 自动新建一个空会话,省去手动点「＋」;
   * ③ 被其他 DSH 实例占用的会话不自动选中(避免一进来就写不进去)。
   * 返回 true 表示已选中会话。
   */
  private async restoreOrCreateSession(): Promise<boolean> {
    const store = this.hub.store;
    if (store.currentSessionId) return false; // 已有选择(用户刚选过),不覆盖
    const folder = this.workspaceFolder();
    const cfg = vscode.workspace.getConfiguration("dsh");
    if (cfg.get<boolean>("rememberLastSession") !== false && folder) {
      const remembered = this.lastSessionByFolder().get(this.normalizeFolder(folder));
      const candidate = remembered ? store.sessions.get(remembered) : undefined;
      const usable = remembered !== undefined && candidate !== undefined && !store.archivedSessionIds.has(remembered) && !this.lockedSessions.has(remembered);
      if (usable) {
        try {
          await this.hub.openSession(remembered);
          // 恢复的是该会话自己的模型/思考深度,不是部署默认值
          await this.hub.updateCurrentModel(remembered);
          return true;
        } catch {
          // 该会话已不可用(被删/被占用)→ 落到自动新建
        }
      }
    }
    if (cfg.get<boolean>("newSessionOnStartup") === false) return false;
    try {
      const created = await this.hub.createSession();
      if (created) {
        await this.hub.openSession(created);
        await this.hub.applyDefaultReasoningEffort(created);
        await this.hub.updateCurrentModel(created);
        await this.hub.refreshSessions();
        return true;
      }
    } catch (error) {
      console.error("[dsh] auto-create session failed:", error);
    }
    return false;
  }

  /** 工作区目录 → 上次会话 id(globalState 持久化)。 */
  private lastSessionByFolder(): Map<string, string> {
    const raw = this.ctx.globalState.get<Record<string, string>>(LAST_SESSION_KEY) ?? {};
    return new Map(Object.entries(raw));
  }

  private rememberLastSession(sessionId: string | undefined) {
    const folder = this.workspaceFolder();
    if (!folder || !sessionId) return;
    if (vscode.workspace.getConfiguration("dsh").get<boolean>("rememberLastSession") === false) return;
    const map = this.lastSessionByFolder();
    map.set(this.normalizeFolder(folder), sessionId);
    void this.ctx.globalState.update(LAST_SESSION_KEY, Object.fromEntries(map));
  }

  private normalizeFolder(path: string): string {
    return path.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
  }

  /**
   * 对话隔离:切换工作区目录后,若当前会话不属于新目录(或其子目录),
   * 取消选择(下拉回到「— 选择会话 —」),由用户主动选择 —— 与 Claude Code 的目录隔离一致。
   */
  private async clearCrossFolderSession(path: string | null) {
    if (!path) return;
    const store = this.hub.store;
    const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
    const folder = norm(path);
    const current = store.currentSessionId;
    if (current === undefined) return;
    const cur = store.sessions.get(current);
    if (!cur) return;
    const c = norm(cur.cwd ?? "");
    if (!c || c === folder || c.startsWith(folder + "/")) return; // 属于新目录,保留
    store.selectSession(undefined);
  }

  /**
   * 计划审批:把计划文本写入持久文件(Claude Code 计划窗口同款,纯文本等宽字体),
   * 并在编辑器区打开;同一会话的后续计划更新原地覆盖同一文件,已打开编辑器自动刷新。
   */
  private async updatePlanDocument(sessionId: string, plan: string) {
    const content = `${t("plan.reviewHeader")}\n\n${plan}`;
    try {
      const uri = await this.planUriFor(sessionId);
      await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
      // 迁移:旧版 .txt 计划文件按新 .md 路径覆盖后清理旧文件
      const prev = this.planFiles.get(sessionId);
      if (prev && prev !== uri.fsPath) {
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(prev), { useTrash: false });
        } catch {
          // 旧文件清理失败不影响新计划
        }
      }
      this.planFiles.set(sessionId, uri.fsPath);
      void this.ctx.globalState.update(PLAN_FILES_KEY, Object.fromEntries(this.planFiles));
      // 通知前端把计划文件计入本轮产物(📦 产物卡)
      this.post({ kind: "planFile", sessionId, path: uri.fsPath });
      // 已在编辑器打开则磁盘写入会自动刷新;否则打开(Claude Code 同款旁侧预览)
      const open = vscode.window.visibleTextEditors.some((e) => e.document.uri.toString() === uri.toString());
      if (!open) {
        const doc = await vscode.workspace.openTextDocument(uri);
        // 预览模式,在当前编辑器组打开为子 tab(不再新开编辑器组/窗口)
        await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
      }
    } catch (error) {
      console.error("[dsh] plan document write/open failed:", error);
    }
  }

  /** 计划文件位置:工作区 .dsh/plans(便于在产物/资源管理器中查看),无工作区时回退全局存储。 */
  private async planUriFor(sessionId: string): Promise<vscode.Uri> {
    const cwd = this.hub.store.sessions.get(sessionId)?.cwd ?? folderCwd();
    if (cwd) {
      const dir = vscode.Uri.joinPath(vscode.Uri.file(cwd), ".dsh", "plans");
      await vscode.workspace.fs.createDirectory(dir);
      return vscode.Uri.joinPath(dir, this.planNameFor(sessionId));
    }
    const dir = vscode.Uri.joinPath(this.ctx.globalStorageUri, "dsh-plans");
    await vscode.workspace.fs.createDirectory(dir);
    return vscode.Uri.joinPath(dir, this.planNameFor(sessionId));
  }

  /** 计划文件的可读命名:优先会话标题(清理非法字符),否则短 id;跨会话同名时追加短 id 防覆盖。 */
  private planNameFor(sessionId: string): string {
    const title = (this.hub.store.sessions.get(sessionId)?.title ?? "").trim();
    const base = title ? sanitizeFileName(title) : sessionId.slice(0, 8);
    const name = `plan-${base}.md`;
    const taken = [...this.planFiles.entries()].some(([sid, path]) => sid !== sessionId && basename(path) === name);
    return taken ? `plan-${base}-${sessionId.slice(0, 8)}.md` : name;
  }

  /** 重新打开某会话的计划文本(重启 VS Code 后选择该会话时调用),当前编辑器组预览 tab。 */
  private async openPlanFile(path: string) {
    try {
      const uri = vscode.Uri.file(path);
      await vscode.workspace.fs.stat(uri);
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
    } catch {
      // 文件缺失/不可读时静默,不打断会话切换
    }
  }

  /** 产物是 git 已跟踪文件时:默认打开「HEAD → 工作树」diff 视图,改动一眼可见;失败回退普通打开。 */
  private async tryOpenGitDiff(filePath: string): Promise<boolean> {
    try {
      const headUri = await gitHeadUriForFile(filePath);
      if (!headUri) return false;
      await vscode.commands.executeCommand("vscode.diff", headUri, vscode.Uri.file(filePath), `${basename(filePath)} (HEAD → Working Tree)`);
      return true;
    } catch {
      return false;
    }
  }

  /** 定时任务面板是否打开(打开时 schedule/changed 失效通知会主动重推目录)。 */
  private schedulePanelOpen = false;
  /** 限时提问的等待流句柄(frameRpcId → 句柄),作答/取消/到期后释放。 */
  private readonly questionWaits = new Map<string, { cancel(): void }>();
  /** 被其他 DSH 实例占用的会话(写操作被拒 → session/writer-held)。 */
  private readonly lockedSessions = new Set<string>();
  /** 进程级权限预设目录缓存(permissionPresets/catalog);undefined = 尚未拉取,空数组 = 旧宿主无该端点。 */
  private permissionCatalogCache: { value: string; name: string; description?: string }[] | undefined;

  /**
   * 拉取进程级权限目录。force 时重新读取,以发现运行中刚启用的实验权限插件
   * (例如自动审查);旧宿主(无该端点)返回空数组,此时退回投影里可能带上的 options。
   */
  private async ensurePermissionCatalog(force = false): Promise<{ value: string; name: string; description?: string }[]> {
    if (!force && this.permissionCatalogCache !== undefined) return this.permissionCatalogCache;
    const catalog = await this.hub.permissionCatalog();
    if (catalog?.options) this.permissionCatalogCache = catalog.options;
    else if (this.permissionCatalogCache === undefined) this.permissionCatalogCache = [];
    return this.permissionCatalogCache;
  }

  /**
   * 权限下拉的数据 = 目录选项 + 会话当前值。
   * 会话 permissions 投影只保证「当前值」;可选项在进程级目录里(官方网页端同款分工)。
   * 目录为空(旧宿主)时退回投影自带 options,保证不会把一个能用的下拉清空。
   */
  private mergePermissions(
    sessionId: string,
    projection: unknown,
  ): { options: { value: string; name: string; description?: string }[]; currentValue: string } {
    const incoming = (projection ?? {}) as { options?: { value: string; name: string; description?: string }[]; currentValue?: string };
    const catalogOptions = this.permissionCatalogCache ?? [];
    const options = catalogOptions.length > 0 ? catalogOptions : incoming.options ?? [];
    return { options, currentValue: incoming.currentValue ?? "" };
  }

  /** 拉取目录后重推当前会话的权限数据(启动时目录可能比投影晚到)。 */
  private async pushPermissions(sessionId: string) {
    await this.ensurePermissionCatalog(true);
    if (this.hub.store.currentSessionId !== sessionId) return;
    this.post({
      kind: "permissions",
      sessionId,
      value: this.mergePermissions(sessionId, this.hub.store.permissions.get(sessionId)),
    });
  }

  /**
   * 会话被其他 DSH 实例占用(session/writer-held)时的处理。
   * 触发条件:同一 DSH_HOME 下同时跑着多个 DSH 实例(桌面端 / 另一个 dsh web / 本扩展启动的服务器),
   * 其中一方已把该会话挂上写句柄,另一方任何写操作(切模型 / 重命名 / 发消息)都会被拒绝。
   * 这类故障与扩展自身无关,但原始报错难以理解 —— 这里换成可操作的中文说明,并在输入框上方挂一条占用提示。
   * 返回 true 表示已按占用处理(调用方不要再报通用错误)。
   */
  private reportSessionLock(error: unknown, sessionId: string | null | undefined): boolean {
    const held = error instanceof DshApiError && (error.code === "session/writer-held" || /already owned by an active write handle/i.test(error.message));
    if (!held) return false;
    if (sessionId) this.lockedSessions.add(sessionId);
    this.post({ kind: "sessionLocked", sessionId: sessionId ?? null, locked: true });
    this.post({ kind: "notice", message: t("notice.sessionInUse"), level: "warning" });
    return true;
  }

  /** 写操作成功 → 该会话的占用已解除(用户可能已在另一端退出)。 */
  private clearSessionLock(sessionId: string | null | undefined): void {
    if (!sessionId || !this.lockedSessions.delete(sessionId)) return;
    this.post({ kind: "sessionLocked", sessionId, locked: false });
  }

  /**
   * 由 subagentCatalog 投影构造子代理目录条目(0.1.7 起取代 subagents/list 端点)。
   * 运行态取自子会话自身的 turn 状态(session/list 已包含这些会话)。
   */
  private subagentEntries(parentSessionId: string) {
    const rows = this.hub.store.subagentCatalog.get(parentSessionId) ?? [];
    return rows.map((row) => ({
      kind: "child",
      id: row.id,
      mode: row.mode === "one-shot" ? "one-shot" : "continuable",
      activity: this.hub.store.sessions.get(row.id)?.running === true ? "running" : "inactive",
      ...(row.label ? { label: row.label } : {}),
      ...(row.name ? { name: row.name } : {}),
    }));
  }

  /**
   * 该错误是否为「宿主已移除预设作者端点」(0.1.7-rc.2 起 copy / deletePreset /
   * openAgentPresetDirectory 整体下线;老宿主返回 gateway/method-unavailable,
   * 未知端点也可能落到 gateway/internal)。
   */
  private presetAuthoringGone(error: unknown): boolean {
    if (!(error instanceof DshApiError)) return false;
    return /method-unavailable|ambiguous-endpoint|unknown-endpoint|internal/i.test(error.code) || /no such|not found|unknown/i.test(error.message);
  }

  /**
   * 读取全局保留任务目录并推给面板。
   * 宿主未启用定时任务插件时网关返回 gateway/method-unavailable:此时推 available:false,
   * 面板显示「宿主未启用定时任务」而不是报错(0.1.7 起定时任务默认关闭)。
   */
  /** 模型目录变更后重读当前会话(保留会话本地选择,只刷新列表/推理等级)。 */
  private async refreshCurrentModels() {
    const current = this.hub.store.currentSessionId;
    if (!current) return;
    try {
      const value = await this.hub.getSessionModels(current);
      this.post({ kind: "models", sessionId: current, value });
    } catch {
      // 目录暂时不可用:保留界面上的旧选择,下一次打开菜单会重试
    }
  }

  private async pushScheduleCatalog(requestId?: unknown) {    try {
      const entries = await this.hub.scheduleCatalog();
      this.post({
        kind: "schedule",
        requestId,
        available: true,
        api: this.hub.scheduleVersion ?? "v1",
        entries,
        ...(this.hub.scheduleDeliveryLimits ? { deliveryLimits: this.hub.scheduleDeliveryLimits } : {}),
      });
    } catch (error) {
      const unavailable = error instanceof DshApiError && /method-unavailable|service-unavailable|namespace/i.test(error.code);
      this.post({ kind: "schedule", requestId, available: !unavailable, entries: null, error: String(error) });
    }
  }

  private serializeSessions(): StoredSession[] {
    return this.hub.store.listSessions().map((s) => {
      const pending = this.hub.store.pendingFor(s.sessionId);
      // 提交信息的一次性会话在生成期间本地隐藏(0.1.7 起归档会 block 掉回合,不能再先归档)
      const archived = this.hub.store.archivedSessionIds.has(s.sessionId) || isHiddenCommitSession(s.sessionId);
      return { ...s, unread: this.hub.store.unreadSessionIds.has(s.sessionId) && !archived, ...(pending ? { pending } : {}) };
    });
  }

  private serializeWorkspaces() {
    const store = this.hub.store;
    // 提交信息会话在生成期间按归档语义隐藏(0.1.7 起归档会 block 掉回合,不能先归档再生成)
    const archived = new Set(store.archivedSessionIds);
    for (const session of store.listSessions()) {
      if (isHiddenCommitSession(session.sessionId)) archived.add(session.sessionId);
    }
    return {
      workspaces: store.listWorkspaces(),
      workspaceOrder: store.workspaceOrder,
      archivedSessionIds: [...archived],
    };
  }

  private serializeEvent(stored: StoredEvent): { event: unknown; view?: unknown } {
    return { event: stored.event, ...(stored.view ? { view: stored.view } : {}) };
  }

  /**
   * 批量序列化(init / historyMore 载荷):合并同一 (turn, step, index) 内连续的
   * assistant/chunk text-delta / reasoning-delta 事件,显著减小长会话的 wire 载荷
   * 与 webview 重放事件数。合并后事件 data 为克隆对象,不修改存储内的事件。
   */
  private serializeEventsForWire(stored: StoredEvent[]): { event: any; view?: unknown }[] {
    const out: { event: any; view?: unknown }[] = [];
    // 正在合并的 delta 组:文本用数组累积,组结束时 join 一次。
    // 旧实现每来一个 delta 就把「已合并文本 + 新片段」拼成新字符串,长会话里一块可能上千个 delta,
    // 等于反复复制整段文本(平方级);这也是打开超长对话会卡住的一个真实来源。
    let pending: { event: any; parts: string[] } | null = null;
    const flush = () => {
      if (!pending) return;
      const chunk = { ...pending.event.data.chunk, text: pending.parts.join("") };
      out.push({ event: { ...pending.event, data: { ...pending.event.data, chunk } } });
      pending = null;
    };
    for (const item of stored) {
      const ev = item.event;
      if (ev.type === "assistant/chunk") {
        const chunk = ev.data?.chunk ?? {};
        const kind = chunk.type;
        const key = `${ev.data?.turn ?? ""}|${ev.data?.step ?? ""}|${chunk.index ?? ""}`;
        if (kind === "text-delta" || kind === "reasoning-delta") {
          if (
            pending &&
            pending.event.data?.chunk?.type === kind &&
            `${pending.event.data?.turn ?? ""}|${pending.event.data?.step ?? ""}|${pending.event.data?.chunk?.index ?? ""}` === key
          ) {
            pending.parts.push(String(chunk.text ?? ""));
            pending.event = { ...pending.event, seq: ev.seq };
            continue;
          }
          flush();
          pending = { event: { ...ev, data: { ...(ev.data ?? {}), chunk: { ...chunk } } }, parts: [String(chunk.text ?? "")] };
          continue;
        }
        flush();
        out.push({ event: { ...ev, data: { ...(ev.data ?? {}), chunk: { ...chunk } } } });
        continue;
      }
      flush();
      out.push({ event: ev, ...(item.view ? { view: item.view } : {}) });
    }
    flush();
    return out;
  }

  private async pushFullState() {
    const store = this.hub.store;
    const current = store.currentSessionId;
    this.post({
      kind: "init",
      lang: effectiveLanguage(),
      languagePref: this.languagePref(),
      agentDirs: this.agentDirsConfig(),
      composerPrefs: this.composerPrefs(),
      // 思考翻译能力(0.2.1 实验性插件 cotTranslation):不可用时界面不显示「译」按钮
      cotTranslation: { available: this.hub.cotTranslation.available, targetLanguage: this.hub.cotTranslation.targetLanguage },
      status: this.hub.status,
      sessions: this.serializeSessions(),
      ...this.serializeWorkspaces(),
      workspaceFolder: this.workspaceFolder(),
      current,
      events: current ? this.serializeEventsForWire(store.eventsFor(current)) : [],
      approvals: current ? [...store.pendingApprovals.values()].filter((a) => a.sessionId === current) : [],
      questions: current ? [...store.pendingQuestions.values()].filter((q) => q.sessionId === current) : [],
      queue: current ? store.queues.get(current) ?? [] : [],
      jobs: current ? store.jobs.get(current) ?? [] : [],
      running: current ? (store.sessions.get(current)?.running ?? false) : false,
      goal: current ? store.goals.get(current) : undefined,
      context: current ? store.context.get(current) : undefined,
      breakdown: current ? store.breakdown.get(current) : undefined,
      permissions: current ? this.mergePermissions(current, store.permissions.get(current)) : undefined,
      stats: current ? store.stats.get(current) : undefined,
      todos: current ? store.todos.get(current) : undefined,
      // 0.2.1:当前生效工作目录(与会话头 cwd 不同,后者是创建时的项目目录)
      workingDirectory: current ? (store.workingDirectories.get(current) ?? null) : undefined,
      // 0.2.x:限时提问投影(刷新后仍可还原待答卡片)
      userQuestions: current ? store.userQuestions.get(current) : undefined,
      // 0.2.x:计划模式投影(有效态 = pending ? !active : active)
      plan: current ? store.plans.get(current) : undefined,
      // 0.2.2-rc.2:失败回合的继续生成资格
      continuation: current ? (store.continuations.get(current) ?? null) : null,
      // 回合级 Git 回退默认关闭:设置 dsh.installRollbackPlugin 开启后才显示/生效
      rollbackEnabled: vscode.workspace.getConfiguration("dsh").get<boolean>("installRollbackPlugin", false),
      // 0.2.2-rc.2+:按会话的 AgentTeam 开关(投影缺席 = 未组合该插件)
      agentTeam: current ? store.agentTeams.get(current) : undefined,
      feedback: current ? [...(store.feedback.get(current)?.values() ?? [])] : undefined,
      hasMore: current ? (store.historyHasMore.get(current) ?? false) : false,
      planFile: current ? this.planFiles.get(current) : undefined,
    });
    // 回合级 Git 回退快照状态(异步读盘,单独推送)
    if (current) void this.refreshRollback(current);
  }

  // ---------- 回合级 Git 回退(服务端插件快照 + 本地执行恢复) ----------

  /** 建立工作区 .dsh/rollback 记录文件监控(服务端插件按回合写入)。 */
  private setupRollbackWatchers() {
    const watchers: vscode.FileSystemWatcher[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/.dsh/rollback/*.json"));
      const onChange = () => {
        const current = this.hub.store.currentSessionId;
        if (current) this.scheduleRollbackRefresh(current);
      };
      watcher.onDidCreate(onChange);
      watcher.onDidChange(onChange);
      watcher.onDidDelete(onChange);
      watchers.push(watcher);
    }
    this.rollbackWatchers = watchers;
  }

  /** 去抖刷新:服务端一次快照会连续写多条记录,合并为一次读取。 */
  private scheduleRollbackRefresh(sessionId: string) {
    const existing = this.rollbackRefreshTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.rollbackRefreshTimers.delete(sessionId);
      void this.refreshRollback(sessionId);
    }, 400);
    this.rollbackRefreshTimers.set(sessionId, timer);
  }

  /**
   * 会话的**生效**工作目录(0.2.1 workingDirectory 投影);取不到时回退会话头 cwd / 工作区根目录。
   * 检查点的读写、预览、撤销必须全部走这里:Agent 切进 Git 工作树后,记录写在那边,
   * 按会话头 cwd 读会读到旧树甚至空记录,「还原检查点」就会静默无效。
   */
  private sessionCwd(sessionId: string | undefined): string | undefined {
    if (!sessionId) return folderCwd();
    const effective = this.hub.store.workingDirectories.get(sessionId);
    if (typeof effective === "string" && effective) return effective;
    return this.hub.store.sessions.get(sessionId)?.cwd ?? folderCwd();
  }

  /** 正文 markdown 图片的解析缓存(绝对路径 → data URL),同一张图不反复读盘。 */
  private readonly inlineImages = new Map<string, string>();

  /**
   * 把正文里的图片引用解析成 data URL。
   * webview 的 CSP 是 `img-src ${cspSource} data:`,本地文件一律进不来,所以这里读盘后内联。
   * 支持:绝对路径、`file://` URI、相对路径(按会话**生效**工作目录解析)。
   * 限制:只认图片扩展名,单张上限 8MB(避免把整段对话撑爆)。
   */
  private async inlineImageData(rawSrc: string, sessionId: string | undefined): Promise<string> {
    const trimmed = rawSrc.trim().replace(/^<|>$/g, "");
    if (!trimmed) throw new Error("图片路径为空");
    if (/^data:/i.test(trimmed)) return trimmed;
    if (/^https?:/i.test(trimmed)) throw new Error("远程图片不支持(CSP 只允许本地图片)");
    let target = trimmed;
    if (/^file:\/\//i.test(target)) {
      target = fileURLToPath(target);
    } else {
      try {
        target = decodeURI(target);
      } catch {
        // 保留原样(非法百分号编码)
      }
    }
    if (!isAbsolutePath(target)) {
      const base = this.sessionCwd(sessionId) ?? (sessionId ? this.hub.store.sessions.get(sessionId)?.cwd : undefined);
      if (!base) throw new Error("无法定位图片:当前没有工作目录");
      target = join(base, target);
    }
    // 去掉查询串/锚点(markdown 里偶尔带 ?v=1 #frag),否则扩展名判定会失败
    target = target.split("#")[0].split("?")[0];
    const key = target.toLowerCase();
    const cached = this.inlineImages.get(key);
    if (cached) return cached;
    const mime = IMAGE_MIME_BY_EXT[extname(target).toLowerCase()];
    if (!mime) throw new Error(`不支持的图片类型:${extname(target) || "(无扩展名)"}`);
    const uri = vscode.Uri.file(target);
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.size > 8 * 1024 * 1024) throw new Error(`图片过大(${Math.round(stat.size / 1024)} KB,上限 8 MB)`);
    const bytes = await vscode.workspace.fs.readFile(uri);
    const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
    if (this.inlineImages.size > 200) this.inlineImages.clear();
    this.inlineImages.set(key, dataUrl);
    return dataUrl;
  }
  /** 读取会话的回合快照记录并推送给前端(消息操作条据此显示回退按钮)。 */
  private async refreshRollback(sessionId: string) {
    // 回合级 Git 回退默认关闭:设置未开启时不读取旧 .dsh/rollback 记录,也不暴露回退入口
    if (!vscode.workspace.getConfiguration("dsh").get<boolean>("installRollbackPlugin", false)) {
      this.post({ kind: "rollback", sessionId, available: false, checkpoints: [] });
      return;
    }
    // 读**生效**工作目录:Agent 用 working_directory / create_worktree 切走后,
    // 快照记录写在那个目录下;仍按会话头 cwd 读会读到旧树/空记录,「还原检查点」就会静默无效。
    const cwd = this.sessionCwd(sessionId);
    if (!cwd) {
      this.post({ kind: "rollback", sessionId, available: false, checkpoints: [] });
      return;
    }
    const record = await loadRollbackRecord(cwd, sessionId);
    if (!record || record.checkpoints.length === 0) {
      this.post({ kind: "rollback", sessionId, available: false, checkpoints: [], cwd });
      return;
    }
    this.post({
      kind: "rollback",
      sessionId,
      available: true,
      cwd,
      checkpoints: record.checkpoints.map((t) => ({ turn: t.turn, time: t.time })),
    });
  }

  private async onMessage(msg: { kind: string; [key: string]: any }) {
    const store = this.hub.store;
    const current = store.currentSessionId;
    switch (msg.kind) {
      case "ready":
        this.booted = true;
        await this.ensureAndPush();
        break;
      case "send": {
        if (current && typeof msg.text === "string" && msg.text.trim()) {
          try {
            // @智能体名 提及:注入智能体定义上下文(折叠为附件上下文),并从可见文本中移除 @token
            const mention = await this.composeAgentMentions(msg.text);
            let baseText = mention ? mention.text : msg.text;
            const images: { data: string; mediaType: string; name?: string }[] = Array.isArray(msg.images) ? msg.images.slice(0, 8) : [];
            // /技能名 token 展开(仅非纯命令消息;宿主注册技能由 pre-step 边界展开,这里只补本地扫描技能)
            const cmdRaw = baseText.trim();
            const isCmdLine = isCommandLine(cmdRaw) && !(msg.attachments?.length > 0);
            const skillCtx = isCmdLine ? undefined : await this.composeSkillTokens(current, baseText);
            if (skillCtx) baseText = skillCtx.text;
            const contextParts = [mention?.agentParts, skillCtx?.parts].filter(Boolean).join("\n\n") || undefined;
            if (images.length > 0) {
              // 带图片的消息:
              // - 已知斜杠命令且网关支持 images(rc.8+,/goal /plan 等按声明裁决)→ 命令通道;
              // - 其余(含 rc.7 网关不接收图片参数时)→ 官方 session.prompt image 通道
              //   (文本 + 图片内容块,图片不丢失)。
              const content: PromptContentPart[] = images.map((img) => ({
                type: "image",
                mediaType: typeof img.mediaType === "string" ? img.mediaType : "image/png",
                data: img.data,
                ...(img.name ? { name: img.name } : {}),
              }));
              const raw = baseText.trim();
              const isCmdLine = isCommandLine(raw) && !(msg.attachments?.length > 0);
              if (isCmdLine) {
                const cmdName = raw.split(/\s+/)[0].slice(1);
                // 0.1.5:命令是否接受附件由该命令自身的描述符声明(input.attachments)决定,
                // 不再以"目录中存在任一支持附件的命令"作为全局判据
                if ((await this.hub.isKnownCommand(current, cmdName)) && (await this.hub.commandAcceptsAttachments(current, cmdName))) {
                  await this.runCommandAndNotify(current, raw, images);
                } else {
                  const text = await this.composeWithAttachments(baseText, msg.attachments, contextParts);
                  content.push({ type: "text", text });
                  await this.hub.sendParts(current, content);
                }
              } else {
                const text = await this.composeWithAttachments(baseText, msg.attachments, contextParts);
                content.push({ type: "text", text });
                await this.hub.sendParts(current, content);
              }
            } else {
              const raw = baseText.trim();
              // 斜杠 token 路由(与网页端裁决一致):
              // - 已知宿主命令 → 命令通道(commands.execute,不产生模型回合);
              // - 其他 token(技能 /name 等)→ 普通 prompt,由宿主 pre-step 边界注入技能正文。
              if (isCommandLine(raw) && !(msg.attachments?.length > 0)) {
                const cmdName = raw.split(/\s+/)[0].slice(1);
                if (await this.hub.isKnownCommand(current, cmdName)) {
                  await this.runCommandAndNotify(current, raw);
                } else {
                  const text = await this.composeWithAttachments(baseText, msg.attachments, contextParts);
                  await this.hub.send(current, text);
                }
              } else {
                const text = await this.composeWithAttachments(baseText, msg.attachments, contextParts);
                await this.hub.send(current, text);
              }
            }
          } catch (error) {
            // 错误已通过 notice 提示;若因会话被其他 DSH 实例占用,则额外挂占用提示条
            this.reportSessionLock(error, current);
          }
        }
        break;
      }
      case "pickImages": {
        try {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: true,
            openLabel: t("dlg.addImage"),
            filters: { [t("dlg.imageFilter")]: ["png", "jpg", "jpeg", "gif", "webp"] },
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          });
          if (!picked || picked.length === 0) break;
          const images: { data: string; mediaType: string; name: string }[] = [];
          for (const uri of picked.slice(0, 8)) {
            const raw = await vscode.workspace.fs.readFile(uri);
            if (raw.byteLength > 6 * 1024 * 1024) {
              this.post({ kind: "notice", message: t("notice.imageTooLarge", { name: uri.fsPath }), level: "warning" });
              continue;
            }
            const name = uri.fsPath.replace(/\\/g, "/").split("/").pop() ?? "image";
            // 按字节探测真实类型:扩展名只是候选,类型不匹配时 rc.1 会以 IMAGE_TYPE_MISMATCH 拒绝
            const mediaType = detectImageMediaType(new Uint8Array(raw));
            if (!mediaType) {
              this.post({
                kind: "notice",
                message: t("notice.attachmentsFailed", { error: `无法识别的图片格式(${name});支持 PNG/JPEG/GIF/WebP` }),
                level: "warning",
              });
              continue;
            }
            images.push({ data: Buffer.from(raw).toString("base64"), mediaType, name });
          }
          if (images.length > 0) this.post({ kind: "imagesPicked", images });
        } catch (error) {
          this.post({ kind: "notice", message: t("notice.attachmentsFailed", { error: String(error) }), level: "error" });
        }
        break;
      }
      case "attachmentRead": {
        if (current && typeof msg.attachmentId === "string" && typeof msg.messageId === "string") {
          try {
            const value = await this.hub.readAttachment(current, msg.attachmentId);
            this.post({ kind: "attachmentData", messageId: msg.messageId, attachmentId: msg.attachmentId, data: value.data, mediaType: value.attachment?.mediaType });
          } catch (error) {
            this.post({ kind: "attachmentData", messageId: msg.messageId, attachmentId: msg.attachmentId, error: String(error) });
          }
        }
        break;
      }
      case "searchSessions": {
        if (typeof msg.query === "string" && msg.query.trim()) {
          try {
            const value = await this.hub.searchSessions(msg.query.trim().slice(0, 500));
            this.post({ kind: "searchResults", requestId: msg.requestId, value });
          } catch (error) {
            this.post({ kind: "searchResults", requestId: msg.requestId, value: null, error: String(error) });
          }
        }
        break;
      }
      // ---------- 定时任务(0.1.7 schedule/*) ----------
      case "scheduleOpen": {
        this.schedulePanelOpen = true;
        await this.pushScheduleCatalog(msg.requestId);
        break;
      }
      case "scheduleRefresh": {
        this.schedulePanelOpen = true;
        await this.pushScheduleCatalog(msg.requestId);
        break;
      }
      case "scheduleHistory": {
        if (typeof msg.id === "string") {
          const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
          try {
            const value = await this.hub.scheduleHistory({
              sessionId,
              id: msg.id,
              limit: typeof msg.limit === "number" ? msg.limit : 20,
              ...(typeof msg.before === "string" ? { before: msg.before } : {}),
            });
            this.post({ kind: "scheduleHistory", requestId: msg.requestId, id: msg.id, sessionId, value });
          } catch (error) {
            this.post({ kind: "scheduleHistory", requestId: msg.requestId, id: msg.id, sessionId, value: null, error: String(error) });
          }
        }
        break;
      }
      case "scheduleDelete": {
        if (typeof msg.id === "string") {
          try {
            const result = await this.hub.scheduleDelete(
              msg.id,
              typeof msg.sessionId === "string" ? msg.sessionId : undefined,
              typeof msg.expectedUpdatedAt === "string" ? msg.expectedUpdatedAt : undefined,
            );
            this.post({
              kind: "scheduleDeleted",
              requestId: msg.requestId,
              id: msg.id,
              deleted: result.deleted !== false,
              ...(result.deleted === false ? { code: result.code } : {}),
            });
            await this.pushScheduleCatalog();
          } catch (error) {
            this.post({ kind: "scheduleDeleted", requestId: msg.requestId, id: msg.id, deleted: false, error: String(error) });
          }
        }
        break;
      }
      // ---------- 定时任务 v2(0.2.2 宿主级任务创建 / 编辑 / 立即运行) ----------
      case "scheduleCreate": {
        const request = msg.request;
        if (request && typeof request === "object") {
          try {
            const entry = await this.hub.scheduleCreate(request as Parameters<DshHub["scheduleCreate"]>[0]);
            this.post({ kind: "scheduleSaved", requestId: msg.requestId, created: true, id: entry.id, entry });
            await this.pushScheduleCatalog();
          } catch (error) {
            this.post({ kind: "scheduleSaved", requestId: msg.requestId, created: true, error: String(error) });
          }
        }
        break;
      }
      case "scheduleEdit": {
        if (typeof msg.id === "string" && msg.patch && typeof msg.patch === "object") {
          try {
            const result = await this.hub.scheduleEdit({
              id: msg.id,
              action: "update",
              patch: msg.patch,
              ...(typeof msg.expectedUpdatedAt === "string" ? { expectedUpdatedAt: msg.expectedUpdatedAt } : {}),
            } as Parameters<DshHub["scheduleEdit"]>[0]);
            if ("code" in result) {
              this.post({
                kind: "scheduleSaved",
                requestId: msg.requestId,
                id: msg.id,
                conflict: result.code === "schedule_conflict",
                code: result.code,
                error: result.code === "schedule_conflict" ? t("notice.scheduleConflict") : t("notice.scheduleGone"),
              });
              await this.pushScheduleCatalog();
            } else {
              this.post({ kind: "scheduleSaved", requestId: msg.requestId, id: msg.id, entry: result });
              await this.pushScheduleCatalog();
            }
          } catch (error) {
            this.post({ kind: "scheduleSaved", requestId: msg.requestId, id: msg.id, error: String(error) });
          }
        }
        break;
      }
      case "scheduleRun": {
        if (typeof msg.id === "string") {
          try {
            const result = await this.hub.scheduleRun(msg.id);
            if ("code" in result) {
              this.post({
                kind: "scheduleRan",
                requestId: msg.requestId,
                id: msg.id,
                pending: result.code === "schedule_execution_pending",
                error: result.code === "schedule_not_found" ? t("notice.scheduleGone") : undefined,
              });
            } else {
              this.post({ kind: "scheduleRan", requestId: msg.requestId, id: msg.id, entry: result });
            }
            await this.pushScheduleCatalog();
          } catch (error) {
            this.post({ kind: "scheduleRan", requestId: msg.requestId, id: msg.id, error: String(error) });
          }
        }
        break;
      }
      case "scheduleDeleteInactive": {
        try {
          const result = await this.hub.scheduleDeleteInactive();
          this.post({ kind: "scheduleInactiveCleared", requestId: msg.requestId, deleted: result.deleted });
          await this.pushScheduleCatalog();
        } catch (error) {
          this.post({ kind: "scheduleInactiveCleared", requestId: msg.requestId, error: String(error) });
        }
        break;
      }
      // ---------- 逐消息反馈(0.1.7 messageFeedback/*) ----------
      case "messageFeedback": {
        const sessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : current;
        if (sessionId && typeof msg.messageId === "string" && (msg.rating === "positive" || msg.rating === "negative")) {
          try {
            const result = await this.hub.putFeedback(sessionId, msg.messageId, msg.rating);
            if (result.ok !== true) {
              this.post({ kind: "notice", message: t("notice.feedbackConflict"), level: "warning" });
            }
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.feedbackFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "messageFeedbackClear": {
        const sessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : current;
        if (sessionId && typeof msg.messageId === "string") {
          try {
            await this.hub.deleteFeedback(sessionId, msg.messageId);
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.feedbackFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      // ---------- 工作区管理 ----------
      case "workspaceAdd": {
        try {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: t("dlg.addWorkspace"),
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          });
          const path = picked?.[0]?.fsPath;
          if (!path) break;
          await this.hub.createWorkspace(path);
          await this.hub.refreshWorkspaces();
          this.post({ kind: "workspaces", workspaces: this.serializeWorkspaces() });
        } catch (error) {
          this.post({ kind: "notice", message: t("notice.workspaceAddFailed", { error: String(error) }), level: "error" });
        }
        break;
      }
      case "workspaceRename": {
        if (typeof msg.workspaceId === "string" && typeof msg.title === "string" && msg.title.trim()) {
          try {
            await this.hub.renameWorkspace(msg.workspaceId, msg.title.trim());
            await this.hub.refreshWorkspaces();
            this.post({ kind: "workspaces", workspaces: this.serializeWorkspaces() });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.workspaceRenameFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "workspaceDelete": {
        if (typeof msg.workspaceId === "string") {
          try {
            await this.hub.deleteWorkspace(msg.workspaceId);
            await this.hub.refreshWorkspaces();
            this.post({ kind: "workspaces", workspaces: this.serializeWorkspaces() });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.workspaceDeleteFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "workspaceMove": {
        if (typeof msg.workspaceId === "string") {
          try {
            await this.hub.moveWorkspace(msg.workspaceId, typeof msg.beforeWorkspaceId === "string" ? msg.beforeWorkspaceId : undefined);
            await this.hub.refreshWorkspaces();
            this.post({ kind: "workspaces", workspaces: this.serializeWorkspaces() });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.workspaceMoveFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "sessionMove": {
        if (typeof msg.workspaceId === "string" && typeof msg.sessionId === "string") {
          try {
            await this.hub.moveSessionInWorkspace(msg.workspaceId, msg.sessionId, typeof msg.beforeSessionId === "string" ? msg.beforeSessionId : undefined);
            await this.hub.refreshWorkspaces();
            this.post({ kind: "workspaces", workspaces: this.serializeWorkspaces() });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.sessionMoveFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "unarchiveSession": {
        // 官方 wire 无 unarchive 端点;归档会话仍可打开(归档只是从分组表面隐藏)
        if (typeof msg.sessionId === "string") {
          await this.hub.openSession(msg.sessionId);
          await this.pushFullState();
        }
        break;
      }
      case "getActiveFile":
        this.postActiveFile();
        break;
      case "pickAttachments": {
        try {
          const mode: "file" | "folder" | undefined = msg.mode === "folder" ? "folder" : msg.mode === "file" ? "file" : undefined;
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: mode !== "folder",
            canSelectFolders: mode !== "file",
            canSelectMany: true,
            openLabel: mode === "folder" ? t("dlg.addFolder") : mode === "file" ? t("dlg.addFile") : t("dlg.addToChat"),
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          });
          if (!picked || picked.length === 0) break;
          const attachments: { kind: "file" | "folder"; path: string; label: string }[] = picked.slice(0, 10).map((uri) => ({
            kind: "file" as "file",
            path: uri.fsPath,
            label: uri.fsPath.replace(/\\/g, "/").split("/").pop() ?? uri.fsPath,
          }));
          // 目录判断:无扩展名且 stat 为目录
          for (const a of attachments) {
            try {
              const stat = await vscode.workspace.fs.stat(vscode.Uri.file(a.path));
              if (stat.type === vscode.FileType.Directory) a.kind = "folder";
            } catch {
              // 保持 file
            }
          }
          this.post({ kind: "attachmentsPicked", attachments });
        } catch (error) {
          this.post({ kind: "notice", message: t("notice.attachmentsFailed", { error: String(error) }), level: "error" });
        }
        break;
      }
      case "attachPastedPaths": {
        // 粘贴复制的本地文件/文件夹(资源管理器复制 → file:// URI 或盘符/UNC 路径)
        const rawPaths: unknown = msg.paths;
        if (!Array.isArray(rawPaths)) break;
        try {
          const attachments: { kind: "file" | "folder"; path: string; label: string }[] = [];
          for (const item of rawPaths.slice(0, 10)) {
            if (typeof item !== "string") continue;
            const path = item.trim().replace(/^"|"$/g, "");
            if (!path) continue;
            let fsPath = path;
            if (/^file:\/\//i.test(fsPath)) {
              try {
                fsPath = vscode.Uri.parse(fsPath).fsPath;
              } catch {
                continue;
              }
            }
            try {
              const stat = await vscode.workspace.fs.stat(vscode.Uri.file(fsPath));
              if (stat.type === vscode.FileType.Directory) {
                attachments.push({ kind: "folder", path: fsPath, label: fsPath.replace(/\\/g, "/").split("/").pop() ?? fsPath });
              } else {
                attachments.push({ kind: "file", path: fsPath, label: fsPath.replace(/\\/g, "/").split("/").pop() ?? fsPath });
              }
            } catch {
              // 路径不存在或不可访问:跳过
            }
          }
          if (attachments.length > 0) this.post({ kind: "attachmentsPicked", attachments });
          else this.post({ kind: "notice", message: t("notice.attachmentsFailed", { error: "粘贴的路径不存在或不可访问(如需粘贴为文本,请勿使用文件列表形式)" }), level: "warning" });
        } catch (error) {
          this.post({ kind: "notice", message: t("notice.attachmentsFailed", { error: String(error) }), level: "error" });
        }
        break;
      }
      case "getSkills": {
        if (current) {
          try {
            const value = await this.hub.getSkills(current);
            this.post({ kind: "skills", sessionId: current, value });
          } catch (error) {
            this.post({ kind: "skills", sessionId: current, value: null, error: String(error) });
          }
        }
        break;
      }
      case "getClaudeConfig": {
        // 扫描工作区的智能体/技能配置目录:.claude / .codex / .github(Copilot)
        // 各目录族由 dsh.agentConfigDirs 勾选控制,全部勾选则全部扫描(默认全开)
        const empty = { claudeMd: false, commands: [], skills: [], codexConfig: false, codexSkills: [], copilotInstructions: null, copilotInstructionFiles: [], copilotAgents: [], copilotPrompts: [], dshSkills: [], dshAgents: [], dshMemory: [] };
        try {
          const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
          const value = folder ? await scanAgentConfigs(folder, this.agentDirsConfig()) : empty;
          this.post({ kind: "claudeConfig", value });
        } catch (error) {
          this.post({ kind: "claudeConfig", value: empty, error: String(error) });
        }
        break;
      }
      case "getMentionCandidates": {
        // @ 菜单的文件/会话候选(rc.8 网页端同款):并行拉取,失败时返回空列表
        const agentId = typeof msg.sessionId === "string" ? msg.sessionId : "";
        const query = typeof msg.query === "string" ? msg.query : "";
        if (!agentId) break;
        const [files, sessions] = await Promise.all([
          this.hub.fileReferenceList(agentId, query).catch(() => []),
          this.hub.sessionReferenceCandidates(agentId, query).catch(() => []),
        ]);
        this.post({ kind: "mentionCandidates", query, files, sessions });
        break;
      }
      case "getSubagents": {
        if (current) {
          // 0.1.7 起 subagents/list 端点移除:改为读 subagentCatalog 投影
          // (父会话的直接子级 + 子会话自身运行态),旧宿主仍走端点回退。
          const rows = store.subagentCatalog.get(current);
          if (rows !== undefined) {
            this.post({
              kind: "subagents",
              sessionId: current,
              value: { entries: this.subagentEntries(current), parentAvailable: true },
            });
            break;
          }
          try {
            const value = await this.hub.listSubagents(current);
            this.post({ kind: "subagents", sessionId: current, value });
          } catch (error) {
            this.post({
              kind: "subagents",
              sessionId: current,
              value: store.sessions.has(current) ? { entries: this.subagentEntries(current), parentAvailable: true } : null,
              error: String(error),
            });
          }
        }
        break;
      }
      case "subagentPreview": {
        if (current && typeof msg.childId === "string") {
          try {
            const history = await this.hub.subagentHistory(current, msg.childId, msg.mode === "one-shot" ? "one-shot" : "continuable");
            const last = [...history.events].reverse().find((h) => h.event.type === "assistant/message");
            const text = (last?.event.data?.message?.content ?? [])
              .filter((b: any) => b?.type === "text")
              .map((b: any) => b.text)
              .join("\n");
            this.post({ kind: "subagentPreview", childId: msg.childId, preview: text.slice(0, 600) || t("notice.subagentNoReply") });
          } catch (error) {
            this.post({ kind: "subagentPreview", childId: msg.childId, preview: t("notice.subagentPreviewFailed", { error: String(error) }) });
          }
        }
        break;
      }
      case "stop":
        if (current) await this.hub.cancel(current);
        break;
      case "continueGeneration": {
        if (current) {
          try {
            await this.hub.continueGeneration(current);
            this.post({ kind: "continuation", sessionId: current, seq: null });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.continueGenerationFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "setAgentTeam": {
        if (current && typeof msg.enabled === "boolean") {
          try {
            await this.hub.setAgentTeam(current, msg.enabled);
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.agentTeamToggleFailed", { error: String(error) }), level: "error" });
            const old = store.agentTeams.get(current);
            if (old) this.post({ kind: "agentTeam", sessionId: current, value: old });
          }
        }
        break;
      }
      case "select":
        if (typeof msg.sessionId === "string") {
          await this.hub.openSession(msg.sessionId);
          this.rememberLastSession(msg.sessionId);
          await this.hub.updateCurrentModel(msg.sessionId);
          await this.pushFullState();
          // 重新打开该会话的计划文本(上次会话的计划可继续查看/修改)
          const planPath = this.planFiles.get(msg.sessionId);
          if (planPath) void this.openPlanFile(planPath);
        }
        break;
      case "new": {
        const cwd = folderCwd();
        try {
          const sessionId = await this.hub.createSession(cwd);
          this.rememberLastSession(sessionId);
          // 0.1.2:会话事件只随 session/follow 流推送,新建后立即跟随
          void this.hub.openSession(sessionId);
          // 默认思考深度要先落到会话,再读该会话的模型状态;否则会先推一次部署默认值,
          // 让界面短暂显示错误模型/思考深度。
          await this.hub.applyDefaultReasoningEffort(sessionId);
          await this.hub.updateCurrentModel(sessionId);
          await this.pushFullState();
        } catch (error) {
          this.post({ kind: "notice", message: t("notice.newSessionFailed", { error: String(error) }), level: "error" });
        }
        break;
      }
      case "getModels": {
        if (current) {
          try {
            const value = await this.hub.getSessionModels(current);
            this.post({ kind: "models", sessionId: current, value });
          } catch (error) {
            this.post({ kind: "models", sessionId: current, value: null, error: String(error) });
          }
        }
        break;
      }
      case "selectModel": {
        if (current && typeof msg.provider === "string" && typeof msg.model === "string") {
          try {
            // 宿主语义(0.2.1):session/selectModel = 「切换会话本地模型 + 后台保存默认值」;
            // 响应里的 selected 是会话本地选择的权威值,而 session/modelCatalog 返回的是
            // **部署默认值**(后台保存可能还没落地)。以前这里紧跟一次目录读取并用它覆盖界面,
            // 于是第一次切换推理强度会被旧默认值回退成原值 —— 看起来像「点了没反应」;第二次才生效。
            const requestedEffort = typeof msg.effort === "string" ? msg.effort : undefined;
            type Selection = { selected?: { provider: string; model: string; reasoningEffort?: string } };
            const call = async (): Promise<Selection> => this.hub.selectModel(current, msg.provider, msg.model, requestedEffort) as Promise<Selection>;
            let result = await call();
            let selected = result.selected;
            // 宿主把请求的推理强度解析掉了(首次常因模型目录还在刷新):等一拍再试一次,
            // 等价于用户手动点第二次,但由扩展替他完成。
            if (requestedEffort !== undefined && selected?.reasoningEffort !== requestedEffort) {
              await new Promise((resolve) => setTimeout(resolve, 300));
              const retry = await call();
              if (retry?.selected?.reasoningEffort === requestedEffort) {
                result = retry;
                selected = retry.selected;
              }
            }
            // 目录内容(groups/failures)仍以宿主为准,只把 current 固定成「会话本地选择」
            type SessionModels = Awaited<ReturnType<DshHub["getSessionModels"]>>;
            let value: SessionModels | undefined;
            try {
              value = await this.hub.getSessionModels(current);
            } catch {
              value = undefined;
            }
            if (value) {
              const currentSel = selected ?? { provider: msg.provider, model: msg.model, ...(typeof msg.effort === "string" ? { reasoningEffort: msg.effort } : {}) };
              value = { ...value, current: currentSel };
              // 只在拿到目录时回推:拉取失败就保留界面上的乐观选择(不能把模型胶囊清成"模型")
              this.post({ kind: "models", sessionId: current, value });
            }
            // 状态栏跟随会话本地选择,不等后台保存
            const eff = selected?.reasoningEffort ?? (typeof msg.effort === "string" ? msg.effort : undefined);
            this.hub.applyLocalModelSelection(current, selected?.provider ?? msg.provider, selected?.model ?? msg.model, eff);
            this.clearSessionLock(current);
          } catch (error) {
            if (this.reportSessionLock(error, current)) break;
            this.post({ kind: "notice", message: t("notice.modelFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "getPresets": {
        try {
          const value = await this.hub.listPresets();
          this.post({ kind: "presets", value });
        } catch (error) {
          this.post({ kind: "presets", value: null, error: String(error) });
        }
        break;
      }
      case "selectPreset": {
        if (current && typeof msg.preset === "string") {
          try {
            await this.hub.selectPreset(current, msg.preset);
            this.post({ kind: "sessions", sessions: this.serializeSessions() });
            await this.pushFullState();
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.presetFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "rename": {
        if (current && typeof msg.title === "string" && msg.title.trim()) {
          try {
            await this.hub.renameSession(current, msg.title.trim());
            await this.hub.refreshSessions();
            this.post({ kind: "sessions", sessions: this.serializeSessions() });
            this.clearSessionLock(current);
          } catch (error) {
            if (this.reportSessionLock(error, current)) break;
            this.post({ kind: "notice", message: t("notice.renameFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "fork": {
        if (current) {
          try {
            const forked = await this.hub.forkSession(current);
            await this.hub.openSession(forked);
            await this.pushFullState();
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.forkFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "archive": {
        if (current) {
          try {
            await this.hub.archiveSession(current);
            // 归档后选择下一个常规会话 —— 仅限当前工作目录内(严格目录隔离,绝不激活其他目录的会话)
            const folder = this.workspaceFolder();
            const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
            const f = folder ? norm(folder) : null;
            const inFolder = (cwd?: string) => {
              if (!f) return true; // 未打开文件夹:不限制
              if (!cwd) return false;
              const c = norm(cwd);
              return c === f || c.startsWith(f + "/");
            };
            const remaining = this.hub.store
              .listSessions()
              .filter((s) => !this.hub.store.archivedSessionIds.has(s.sessionId) && s.origin !== "subagent" && inFolder(s.cwd));
            const next = remaining[0]?.sessionId;
            if (next && next !== current) {
              this.hub.store.selectSession(next);
            } else {
              this.hub.store.selectSession(undefined);
            }
            await this.pushFullState();
            this.post({ kind: "sessions", sessions: this.serializeSessions() });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.archiveFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "archiveSessionOnly": {
        // 从工作区面板归档会话(不切换当前会话)
        if (typeof msg.sessionId === "string") {
          try {
            await this.hub.archiveSession(msg.sessionId);
            await this.hub.refreshSessions();
            await this.hub.refreshWorkspaces();
            this.post({ kind: "sessions", sessions: this.serializeSessions() });
            this.post({ kind: "workspaces", workspaces: this.serializeWorkspaces() });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.archiveFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "feedback": {
        // 官方 /feedback 命令记录会话反馈;附带被评价消息的片段
        if (current && (msg.rating === "positive" || msg.rating === "negative")) {
          const snippet = typeof msg.snippet === "string" ? msg.snippet.slice(0, 200) : "";
          const label = msg.rating === "positive" ? "positive" : "negative";
          await this.runCommandAndNotify(current, `/feedback ${label}${snippet ? `: ${snippet}` : ""}`);
        }
        break;
      }
      case "forkAt": {
        // 从指定消息处回退并开启新分支(session.fork atSeq)
        if (current && typeof msg.seq === "number") {
          try {
            const forked = await this.hub.forkSession(current, msg.seq);
            await this.hub.openSession(forked);
            await this.pushFullState();
            this.post({ kind: "notice", message: t("notice.forked"), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.forkFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "command": {
        // 预设命令(计划模式等):走命令执行通道
        if (current && typeof msg.line === "string" && msg.line.trim()) {
          await this.runCommandAndNotify(current, msg.line.trim());
        }
        break;
      }
      case "permission": {
        if (current && typeof msg.preset === "string") {
          const result = await this.runCommandAndNotify(current, `/permission ${msg.preset}`);
          if (result.outcome !== "executed") {
            // 回退乐观更新:把存储中的真实权限投影重新推给界面
            this.post({ kind: "permissions", sessionId: current, value: this.mergePermissions(current, store.permissions.get(current)) });
          }
        }
        break;
      }
      case "refreshPermissions": {
        if (current) await this.pushPermissions(current);
        break;
      }
      case "updateQueue": {
        // 排队消息操作:编辑 / 移除 / 插队(session.updateQueue)
        if (typeof msg.sessionId === "string" && typeof msg.itemId === "string" && msg.action && typeof msg.action === "object") {
          try {
            await this.hub.client.updateQueue(msg.sessionId, msg.itemId, msg.action as { kind: "edit"; content: unknown[] } | { kind: "remove" } | { kind: "steer" });
            if (msg.action.kind === "steer") {
              // 插队成功:消息已切入当前回合,当前回答结束后优先处理(网页端为静默,这里给明确反馈)
              this.post({ kind: "notice", message: t("notice.steerAccepted"), level: "info" });
            }
          } catch (error) {
            if (error instanceof DshApiError) {
              if (error.code === "queue-item-not-found") break; // 消息已被认领/开始处理:静默收敛(网页端同款)
              if (error.code === "steer-unavailable") {
                // 当前回合已结束(或取消/出错后队列滞留),steer 不再可用:给出可操作解释
                this.post({ kind: "notice", message: t("notice.steerUnavailable"), level: "warning" });
                break;
              }
            }
            this.post({ kind: "notice", message: t("notice.queueActionFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "cordisApprove": {
        // Cordis 插件审批:授权当前包(approveFutureVersions=false)或授权后续版本(true)
        if (typeof msg.request === "object" && msg.request && typeof msg.request.requestId === "string") {
          const result = await this.hub.cordisApprove(msg.request as CordisRequestRun, msg.approveFutureVersions === true);
          if (result.ok) {
            this.post({ kind: "cordisNotice", message: t("cordis.approved"), level: "info" });
          } else {
            // 授权失败:把审批请求重新推回界面,卡片恢复可重试(网页端此时仍显示待审批)
            this.post({ kind: "cordisRequest", request: msg.request });
            this.post({ kind: "cordisNotice", message: t("cordis.approveFailed", { message: result.message ?? "" }), level: "error" });
          }
        }
        break;
      }
      case "cordisReject": {
        if (typeof msg.requestId === "string") {
          const result = await this.hub.cordisReject(msg.requestId);
          if (!result.ok) this.post({ kind: "notice", message: t("cordis.rejectFailed", { message: result.message ?? "" }), level: "error" });
        }
        break;
      }
      case "openCordisPanel": {
        try {
          await vscode.commands.executeCommand("dsh.openCordisPanel");
        } catch (error) {
          this.post({ kind: "notice", message: t("cordis.panelFailed", { message: String(error) }), level: "error" });
        }
        break;
      }
      case "goalComplete": {
        if (current && msg.ref?.id) {
          try {
            await this.hub.completeGoal(current, msg.ref);
            this.post({ kind: "notice", message: t("notice.goalComplete"), level: "info" });
          } catch (error) {
            if (isGoalGoneError(error)) this.post({ kind: "notice", message: t("notice.goalComplete"), level: "info" });
            else this.post({ kind: "notice", message: t("notice.goalCompleteFailed", { error: String(error) }), level: "error" });
          } finally {
            await this.hub.refreshGoal(current);
          }
        }
        break;
      }
      case "goalEdit": {
        if (current && msg.ref?.id) {
          try {
            await this.hub.editGoal(current, msg.ref, typeof msg.objective === "string" ? msg.objective : undefined);
            this.post({ kind: "notice", message: t("notice.goalEdit"), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.goalEditFailed", { error: String(error) }), level: "error" });
          } finally {
            await this.hub.refreshGoal(current);
          }
        }
        break;
      }
      case "goalResume": {
        if (current && msg.ref?.id) {
          try {
            await this.hub.resumeGoal(current, msg.ref);
            this.post({ kind: "notice", message: t("notice.goalResume"), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.goalResumeFailed", { error: String(error) }), level: "error" });
          } finally {
            await this.hub.refreshGoal(current);
          }
        }
        break;
      }
      case "goalPause": {
        if (current && msg.ref?.id) {
          try {
            await this.hub.pauseGoal(current, msg.ref);
            this.post({ kind: "notice", message: t("notice.goalPause"), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.goalPauseFailed", { error: String(error) }), level: "error" });
          } finally {
            await this.hub.refreshGoal(current);
          }
        }
        break;
      }
      case "goalClear": {
        if (current && msg.ref?.id) {
          try {
            await this.hub.clearGoal(current, msg.ref);
            this.post({ kind: "notice", message: t("notice.goalClear"), level: "info" });
          } catch (error) {
            // 目标可能已经被宿主结束(达到最大轮数等):按"已结束"收敛,不再报错
            if (isGoalGoneError(error)) this.post({ kind: "notice", message: t("notice.goalClear"), level: "info" });
            else this.post({ kind: "notice", message: t("notice.goalClearFailed", { error: String(error) }), level: "error" });
          } finally {
            // 关键:无论成功失败都以服务端投影为准,否则芯片会停在旧的「已阻塞/进行中」红色状态
            await this.hub.refreshGoal(current);
          }
        }
        break;
      }
      case "openFile": {
        // 产物/文件打开:相对路径按会话 cwd 解析(与网页端 openFile 语义一致),非文本文件回退资源管理器
        if (typeof msg.path === "string" && msg.path) {
          let target = msg.path;
          if (!isAbsolutePath(target) && current) {
            // 按**生效**工作目录解析(工作树里点正文路径也能命中),回退到会话头 cwd
            const cwd = this.sessionCwd(current) ?? store.sessions.get(current)?.cwd;
            if (cwd) target = join(cwd, target);
          }
          try {
            // 图片/PDF 等二进制文件:交给 VS Code 的默认查看器(vscode.open),
            // 绝不用 openTextDocument(会把二进制当文本打开而报错或乱码)
            if (!isTextLikePath(target)) {
              await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(target));
              break;
            }
            // 产物是 git 已跟踪文件时:默认打开 HEAD → 工作树 diff,改动一眼可见
            if (await this.tryOpenGitDiff(target)) break;
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
            // 预览模式打开,保持聊天面板焦点(计划待审等文件不进入编辑模式)
            await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
          } catch {
            try {
              await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(target));
            } catch {
              // 无原生揭示能力则忽略
            }
          }
        }
        break;
      }
      case "inlineImage": {
        // 正文里的 markdown 图片:webview 的 CSP 只放行 data: 与扩展资源,
        // 相对/绝对/`file:` 路径都加载不了,必须由宿主读盘后回传 data URL。
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const src = typeof msg.src === "string" ? msg.src : "";
        if (!requestId || !src) break;
        try {
          const dataUrl = await this.inlineImageData(src, current);
          this.post({ kind: "inlineImageData", requestId, dataUrl });
        } catch (error) {
          this.post({ kind: "inlineImageData", requestId, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      }
      case "openImageExternally": {
        // 粘贴/选择的图片只存在于 webview 内存里:先写成临时文件再用系统默认应用打开
        if (typeof msg.data === "string" && msg.data) {
          try {
            const mediaType = typeof msg.mediaType === "string" && msg.mediaType ? msg.mediaType : "image/png";
            const ext = mediaType === "image/jpeg" ? "jpg" : mediaType === "image/webp" ? "webp" : mediaType === "image/gif" ? "gif" : "png";
            const raw = typeof msg.name === "string" && msg.name ? msg.name.replace(/[\\/:*?"<>|]/g, "_") : `image.${ext}`;
            const name = /\.[a-z0-9]+$/i.test(raw) ? raw : `${raw}.${ext}`;
            const dir = join(tmpdir(), "dsh-vscode-images");
            await vscode.workspace.fs.createDirectory(vscode.Uri.file(dir));
            const file = join(dir, name);
            await vscode.workspace.fs.writeFile(vscode.Uri.file(file), Buffer.from(msg.data, "base64"));
            await vscode.env.openExternal(vscode.Uri.file(file));
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.openImageFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "openInDefaultApp": {
        // 交付卡「用默认应用打开」(网页端 presented.defaultApp 同款):交给系统默认程序
        if (typeof msg.path === "string" && msg.path) {
          let target = msg.path;
          if (!isAbsolutePath(target) && current) {
            const cwd = store.sessions.get(current)?.cwd;
            if (cwd) target = join(cwd, target);
          }
          try {
            await vscode.env.openExternal(vscode.Uri.file(target));
          } catch (error) {
            this.post({ kind: "notice", message: String(error), level: "error" });
          }
        }
        break;
      }
      case "copyText": {
        // 会话菜单「复制会话 ID」(0.2.1 网页端同款):剪贴板只有宿主能写
        if (typeof msg.text === "string" && msg.text) {
          try {
            await vscode.env.clipboard.writeText(msg.text);
          } catch (error) {
            this.post({ kind: "notice", message: String(error), level: "error" });
          }
        }
        break;
      }
      case "rollbackApply": {
        // 回合级回退:统一走服务端插件命令通道(命令结果摘要经 runCommandAndNotify 透传)
        // 支持按回合号 /rollback N,或按检查点提交 /rollback <sha>(分叉分隔线兜底路径)
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        const turn = typeof msg.turn === "number" ? msg.turn : NaN;
        const commit = typeof msg.commit === "string" && /^[0-9a-f]{40}$/i.test(msg.commit) ? msg.commit.toLowerCase() : undefined;
        if (!sid) break;
        if (commit) {
          await this.runCommandAndNotify(sid, `/rollback ${commit}`);
        } else if (Number.isFinite(turn)) {
          await this.runCommandAndNotify(sid, `/rollback ${turn}`);
        }
        break;
      }
      case "rollbackForkPreview": {
        // 分叉分隔线「还原检查点」:回到本对话创建前(分叉点)的检查点。
        // 优先用本会话自己的首个检查点(第一回合开始时的快照 = 分叉时刻状态,经 /rollback N 恢复);
        // 本会话没有检查点时(分叉时工作区干净、首快照被跳过),兜底用父会话最后一轮的
        // 回合结束快照(after)—— 即分叉前一刻的确切状态,经 /rollback <sha> 恢复。
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        if (!sid) break;
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const session = store.sessions.get(sid);
        const cwd = this.sessionCwd(sid);
        let preview: Awaited<ReturnType<typeof rollbackPreview>>;
        let targetSessionId: string | undefined;
        let targetCommit: string | undefined;
        if (cwd) {
          const record = await loadRollbackRecord(cwd, sid);
          if (record && record.checkpoints.length > 0) {
            const first = record.checkpoints[0];
            preview = await rollbackPreview(cwd, record, first.turn);
            targetSessionId = sid;
          } else {
            const parentId = session?.parentSessionId;
            if (parentId) {
              const events = this.hub.store.eventsFor(sid);
              const seedEnd = events.findIndex((e) => e.event.type === "session/end-seed");
              const prefix = seedEnd >= 0 ? events.slice(0, seedEnd) : events;
              const lastTurnEnd = [...prefix].reverse().find((e) => e.event.type === "turn/end");
              const turn = lastTurnEnd ? (lastTurnEnd.event.data as { turn?: number } | undefined)?.turn : undefined;
              const parentRecord = typeof turn === "number" ? await loadRollbackRecord(cwd, parentId) : undefined;
              const entry = parentRecord?.checkpoints.find((c) => c.turn === turn);
              if (entry?.after) {
                preview = await forkAfterPreview(cwd, entry);
                targetSessionId = sid;
                targetCommit = entry.after.commit;
              }
            }
          }
        }
        this.post({
          kind: "rollbackPreviewData",
          requestId,
          sessionId: sid,
          ...(preview ? { preview, targetSessionId, targetCommit } : { error: t("rollback.noRecord") }),
        });
        break;
      }
      case "rollbackPreview": {
        // 回退前「代码审核」:工作区相对目标检查点的逐文件差异 + 将删除的未跟踪文件
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        if (!sid) break;
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const session = store.sessions.get(sid);
        const cwd = this.sessionCwd(sid);
        const record = cwd ? await loadRollbackRecord(cwd, sid) : undefined;
        const turn = typeof msg.turn === "number" ? msg.turn : undefined;
        const preview = cwd && record ? await rollbackPreview(cwd, record, turn) : undefined;
        this.post({
          kind: "rollbackPreviewData",
          requestId,
          sessionId: sid,
          ...(preview ? { preview } : { error: t("rollback.noRecord") }),
        });
        break;
      }
      case "rollbackDiff": {
        // 单个文件的完整差异(弹窗内点击展开时按需获取)
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        if (!sid || typeof msg.path !== "string") break;
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const session = store.sessions.get(sid);
        const cwd = this.sessionCwd(sid);
        const record = cwd ? await loadRollbackRecord(cwd, sid) : undefined;
        const turn = typeof msg.turn === "number" ? msg.turn : undefined;
        const entry = record && (typeof turn === "number" ? record.checkpoints.find((c) => c.turn === turn) : record.checkpoints[record.checkpoints.length - 1]);
        const diff = cwd && entry ? await rollbackFileDiff(cwd, entry.commit, msg.path) : undefined;
        this.post({
          kind: "rollbackDiffData",
          requestId,
          sessionId: sid,
          path: msg.path,
          ...(diff !== undefined ? { diff } : { error: "diff unavailable" }),
        });
        break;
      }
      case "rollbackCheckpoints": {
        // 检查点清单弹窗:跨会话扫描全部记录(可在任意对话撤销别的对话产生的改动)
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        if (!sid) break;
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const session = store.sessions.get(sid);
        const cwd = this.sessionCwd(sid);
        const summary = cwd ? await allCheckpointSummaries(cwd) : undefined;
        this.post({
          kind: "rollbackCheckpointsData",
          requestId,
          sessionId: sid,
          ...(summary ? summary : { error: t("rollback.noRecord") }),
        });
        break;
      }
      case "rollbackUndoPreview": {
        // /undo 精确撤销预览:该回合自身产生的改动(diff 回合开始→结束),不动用户提交内容
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        if (!sid) break;
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const session = store.sessions.get(sid);
        const cwd = this.sessionCwd(sid);
        const record = cwd ? await loadRollbackRecord(cwd, sid) : undefined;
        const turn = typeof msg.turn === "number" ? msg.turn : undefined;
        const preview = cwd && record ? await scopedTurnStats(cwd, record, turn) : undefined;
        this.post({
          kind: "rollbackUndoPreviewData",
          requestId,
          sessionId: sid,
          ...(preview ? { preview } : { error: t("rollback.noUndoable") }),
        });
        break;
      }
      case "rollbackUndoDiff": {
        // /undo 预览里单个文件的完整差异(回合开始 → 回合结束)
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        if (!sid || typeof msg.path !== "string") break;
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const session = store.sessions.get(sid);
        const cwd = this.sessionCwd(sid);
        const record = cwd ? await loadRollbackRecord(cwd, sid) : undefined;
        const turn = typeof msg.turn === "number" ? msg.turn : undefined;
        const stats = cwd && record ? await scopedTurnStats(cwd, record, turn) : undefined;
        const diff = cwd && stats ? await scopedTurnFileDiff(cwd, stats.before, stats.after, msg.path) : undefined;
        this.post({
          kind: "rollbackUndoDiffData",
          requestId,
          sessionId: sid,
          path: msg.path,
          ...(diff !== undefined ? { diff } : { error: "diff unavailable" }),
        });
        break;
      }
      case "rollbackUndoApply": {
        // 确认执行精确撤销:走服务端 /undo 命令(结果摘要经 runCommandAndNotify 透传)
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        const turn = typeof msg.turn === "number" ? msg.turn : NaN;
        if (!sid || !Number.isFinite(turn)) break;
        await this.runCommandAndNotify(sid, `/undo ${turn}`);
        break;
      }
      case "rollbackCompare": {
        // 「对比」:用 VS Code 内置 diff 视图打开 检查点版本(git show,经自定义内容提供器)↔ 工作区当前版本
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : current;
        if (!sid || typeof msg.path !== "string") break;
        const session = store.sessions.get(sid);
        const cwd = this.sessionCwd(sid);
        const record = cwd ? await loadRollbackRecord(cwd, sid) : undefined;
        const turn = typeof msg.turn === "number" ? msg.turn : undefined;
        const entry = record && (typeof turn === "number" ? record.checkpoints.find((c) => c.turn === turn) : record.checkpoints[record.checkpoints.length - 1]);
        if (!cwd || !entry) {
          this.post({ kind: "notice", message: t("rollback.compareFailed", { error: t("rollback.noRecord") }), level: "error" });
          break;
        }
        try {
          ensureCompareProvider();
          const name = basename(msg.path);
          const query = `cwd=${encodeURIComponent(cwd)}&commit=${entry.commit}&path=${encodeURIComponent(msg.path)}`;
          const oldUri = vscode.Uri.parse(`${COMPARE_SCHEME}://compare/${encodeURIComponent(name)}?${query}`);
          const newUri = vscode.Uri.file(join(cwd, msg.path));
          await vscode.commands.executeCommand("vscode.diff", oldUri, newUri, name, { preview: true });
        } catch (error) {
          this.post({ kind: "notice", message: t("rollback.compareFailed", { error: String(error) }), level: "error" });
        }
        break;
      }
      case "loadMore":
        if (current) {
          const { hasMore } = await this.hub.loadMoreHistory(current);
          this.post({
            kind: "historyMore",
            sessionId: current,
            events: this.serializeEventsForWire(store.eventsFor(current)),
            hasMore,
          });
        }
        break;
      case "respond":
        if (current && typeof msg.approvalId === "string") {
          await this.hub.respondApproval(current, msg.approvalId, msg.outcome === "rejected" ? "rejected" : "allowed-once");
        }
        break;
      case "answer":
        if (current && typeof msg.frameRpcId === "string" && Array.isArray(msg.answers)) {
          await this.hub.respondQuestion(current, msg.frameRpcId, msg.answers);
        }
        break;
      case "answerCancel":
        if (current && typeof msg.frameRpcId === "string") {
          await this.hub.cancelQuestion(current, msg.frameRpcId);
        }
        break;
      case "goalCreate": {
        if (current && typeof msg.objective === "string" && msg.objective.trim()) {
          try {
            await this.hub.createGoal(current, msg.objective.trim(), typeof msg.maxGoalRounds === "number" ? msg.maxGoalRounds : undefined);
            this.post({ kind: "notice", message: t("notice.goalCreate"), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.goalCreateFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      // ---------- 预设作者 ----------
      case "presetRead": {
        if (typeof msg.preset === "string") {
          try {
            const value = await this.hub.readPreset(msg.preset);
            this.post({ kind: "presetRead", requestId: msg.requestId, value });
          } catch (error) {
            this.post({ kind: "presetRead", requestId: msg.requestId, value: null, error: String(error) });
          }
        }
        break;
      }
      case "presetCopy": {
        if (typeof msg.from === "string" && typeof msg.preset === "string") {
          try {
            await this.hub.copyPreset(msg.from, msg.preset, typeof msg.name === "string" ? msg.name : undefined);
            const value = await this.hub.listPresets();
            this.post({ kind: "presets", value });
            this.post({ kind: "notice", message: t("notice.presetCopied", { preset: msg.preset }), level: "info" });
          } catch (error) {
            if (this.presetAuthoringGone(error)) {
              this.post({ kind: "notice", message: t("notice.presetAuthoringGone"), level: "warning" });
            } else {
              this.post({ kind: "notice", message: t("notice.presetCopyFailed", { error: String(error) }), level: "error" });
            }
          }
        }
        break;
      }
      case "presetRemove": {
        if (typeof msg.preset === "string") {
          try {
            await this.hub.removePreset(msg.preset);
            const value = await this.hub.listPresets();
            this.post({ kind: "presets", value });
            this.post({ kind: "notice", message: t("notice.presetRemoved", { preset: msg.preset }), level: "info" });
          } catch (error) {
            if (this.presetAuthoringGone(error)) {
              this.post({ kind: "notice", message: t("notice.presetAuthoringGone"), level: "warning" });
            } else {
              this.post({ kind: "notice", message: t("notice.presetRemoveFailed", { error: String(error) }), level: "error" });
            }
          }
        }
        break;
      }
      case "presetOpenFolder": {
        if (typeof msg.preset === "string") {
          try {
            const result = await this.hub.openPresetDocument(msg.preset);
            if (!result.opened && result.path) {
              await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(result.path));
            }
            this.post({ kind: "presetFolderOpened", preset: msg.preset, path: result.path });
          } catch (error) {
            if (this.presetAuthoringGone(error)) {
              this.post({ kind: "notice", message: t("notice.presetAuthoringGone"), level: "warning" });
            } else {
              this.post({ kind: "notice", message: t("notice.presetOpenFailed", { error: String(error) }), level: "error" });
            }
          }
        }
        break;
      }
      // ---------- 子代理交互 ----------
      case "subagentOpen": {
        if (current && typeof msg.childId === "string") {
          try {
            const mode: "one-shot" | "continuable" = msg.mode === "one-shot" ? "one-shot" : "continuable";
            const history = await this.hub.subagentHistory(
              current,
              msg.childId,
              mode,
              typeof msg.beforeSeq === "number" ? msg.beforeSeq : undefined,
              typeof msg.beforeSeq === "number" ? 60 : undefined,
            );
            this.post({ kind: "subagentOpen", requestId: msg.requestId, childId: msg.childId, mode, events: history.events, hasMore: history.hasMore, append: !!msg.append });
          } catch (error) {
            this.post({ kind: "subagentOpen", requestId: msg.requestId, childId: msg.childId, error: String(error) });
          }
        }
        break;
      }
      case "subagentPrompt": {
        if (current && typeof msg.childId === "string" && typeof msg.text === "string" && msg.text.trim()) {
          try {
            await this.hub.subagentPrompt(current, msg.childId, msg.text.trim());
            this.post({ kind: "notice", message: t("notice.subagentPrompted"), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.subagentPromptFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "subagentInterrupt": {
        if (current && typeof msg.childId === "string") {
          try {
            await this.hub.subagentInterrupt(current, msg.childId);
            this.post({ kind: "notice", message: t("notice.subagentInterrupted"), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.subagentInterruptFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      // ---------- 设置 / 凭据 / LLM ----------
      case "openExternal": {
        // 用系统浏览器打开外部链接(账号的用量 / 充值页)
        const url = typeof msg.url === "string" ? msg.url : "";
        if (/^https?:\/\//i.test(url)) {
          try {
            await vscode.env.openExternal(vscode.Uri.parse(url));
          } catch (error) {
            this.log(`[openExternal] ${String(error)}`);
          }
        }
        break;
      }
      case "accountGet": {
        // DeepSeek 账号:状态 + 资料 + 余额(0.2.1 accountController;老宿主 404 → available:false)
        try {
          const st = await this.hub.client.accountState();
          const meta = this.accountMeta();
          const signedIn = st.status === "credential-stored";
          const [profile, balance] = signedIn
            ? await Promise.all([
                this.hub.client.accountProfile(meta).catch(() => ({ status: "failed" as const })),
                this.hub.client.accountBalance(meta).catch(() => ({ status: "failed" as const })),
              ])
            : [undefined, undefined];
          this.post({
            kind: "accountState",
            requestId: msg.requestId,
            available: true,
            signedIn,
            links: st.links,
            attempt: st.attempt ?? null,
            profile: profile && profile.status === "ready" ? profile.value : undefined,
            wallets: balance && balance.status === "ready" ? balance.value : undefined,
            bonusWallets: balance && balance.status === "ready" ? balance.bonusWallets : undefined,
            balanceFailed: !!balance && balance.status === "failed",
          });
        } catch (error) {
          const unavailable = error instanceof DshApiError && error.code === "method-unavailable";
          this.post({ kind: "accountState", requestId: msg.requestId, available: !unavailable, error: String(error) });
        }
        break;
      }
      case "accountSignIn": {
        // 登录:宿主给出 authorizeUrl,扩展用系统浏览器打开,用户完成后再拉一次状态
        try {
          const started = await this.hub.client.accountStartSignIn(this.accountMeta(), this.accountCallbackOrigin(), "web");
          const url = typeof started?.attempt?.authorizeUrl === "string" ? started.attempt.authorizeUrl : undefined;
          if (url && started?.attempt?.id) {
            this.openedSignInAttempts.add(started.attempt.id);
            await vscode.env.openExternal(vscode.Uri.parse(url));
          }
          // 宿主常先返回 initializing;authorizeUrl 随后由 account/watch 带来并由
          // postAccountState 打开,这里不要误报「已取消」。
          this.post({ kind: "accountSignInStarted", ok: true, opened: !!url, pending: !url });
        } catch (error) {
          this.post({ kind: "accountSignInStarted", ok: false, error: String(error) });
        }
        break;
      }
      case "accountCancelSignIn": {
        try {
          const st = await this.hub.client.accountState();
          if (st.attempt?.id) await this.hub.client.accountCancelSignIn(st.attempt.id);
        } catch {
          /* 取消失败无需打扰用户 */
        }
        this.post({ kind: "accountSignInStarted", ok: true, cancelled: true });
        break;
      }
      case "accountSignOut": {
        try {
          await this.hub.client.accountSignOut(this.accountMeta());
        } catch (error) {
          this.post({ kind: "notice", message: t("notice.accountSignOutFailed"), level: "warning" });
          this.log(`[account] signOut failed: ${String(error)}`);
        }
        try {
          const st = await this.hub.client.accountState();
          this.post({ kind: "accountState", available: true, signedIn: st.status === "credential-stored", links: st.links, attempt: null });
        } catch {
          /* 状态读取失败时保留界面原状 */
        }
        break;
      }
      case "settingsGet": {
        try {
          const value = await this.hub.settingsDescribe();
          this.post({ kind: "settingsDescribe", requestId: msg.requestId, value });
        } catch (error) {
          this.post({ kind: "settingsDescribe", requestId: msg.requestId, value: null, error: String(error) });
        }
        break;
      }
      case "settingsSave": {
        if (typeof msg.ns === "string" && msg.patch && typeof msg.patch === "object") {
          try {
            const next = await this.hub.settingsUpdate(msg.ns, msg.patch, typeof msg.expectedRevision === "number" ? msg.expectedRevision : undefined);
            this.post({ kind: "settingsSaved", requestId: msg.requestId, namespace: next });
            this.post({ kind: "notice", message: t("notice.settingsSaved", { ns: msg.ns }), level: "info" });
          } catch (error) {
            this.post({ kind: "settingsSaved", requestId: msg.requestId, error: String(error) });
            this.post({ kind: "notice", message: t("notice.settingsSaveFailed", { ns: msg.ns, error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "settingsReset": {
        if (typeof msg.ns === "string") {
          try {
            const next = await this.hub.settingsReplace(msg.ns, {}, typeof msg.expectedRevision === "number" ? msg.expectedRevision : undefined);
            this.post({ kind: "settingsSaved", requestId: msg.requestId, namespace: next });
            this.post({ kind: "notice", message: t("notice.settingsReset", { ns: msg.ns }), level: "info" });
          } catch (error) {
            this.post({ kind: "settingsSaved", requestId: msg.requestId, error: String(error) });
            this.post({ kind: "notice", message: t("notice.settingsSaveFailed", { ns: msg.ns, error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "settingsMutate": {
        if (typeof msg.ns === "string" && Array.isArray(msg.ops)) {
          try {
            const next = await this.hub.settingsMutate(msg.ns, msg.ops, typeof msg.expectedRevision === "number" ? msg.expectedRevision : undefined);
            this.post({ kind: "settingsSaved", requestId: msg.requestId, namespace: next });
          } catch (error) {
            this.post({ kind: "settingsSaved", requestId: msg.requestId, error: String(error) });
            this.post({ kind: "notice", message: t("notice.settingsSaveFailed", { ns: msg.ns, error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "settingsOpenDocument": {
        try {
          await this.hub.settingsOpenDocument();
        } catch (error) {
          this.post({ kind: "notice", message: t("notice.settingsOpenFailed", { error: String(error) }), level: "error" });
        }
        break;
      }
      case "setLanguage": {
        // 从设置面板切换界面语言(写入 dsh.language,全局)
        if (typeof msg.language === "string" && ["auto", ...SUPPORTED_LANGUAGES].includes(msg.language)) {
          try {
            await vscode.workspace.getConfiguration("dsh").update("language", msg.language, vscode.ConfigurationTarget.Global);
            this.post({ kind: "lang", lang: effectiveLanguage(), languagePref: msg.language });
            this.post({ kind: "notice", message: t("notice.languageSet", { lang: msg.language }), level: "info" });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.languageSetFailed", { error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "setHistoryKey": {
        // 方向键历史召回模式(写入 dsh.historyKey,全局):edge / always / off
        const raw = msg.historyKey;
        if (raw === "edge" || raw === "always" || raw === "off") {
          try {
            await vscode.workspace.getConfiguration("dsh").update("historyKey", raw, vscode.ConfigurationTarget.Global);
          } catch (error) {
            console.warn("[dsh] dsh.historyKey not registered, keeping the in-session choice:", error);
          }
          this.post({ kind: "composerPrefs", value: this.composerPrefs() });
        }
        break;
      }
      case "translateReasoning": {
        // 思考翻译(0.2.1 cotTranslation):能力不可用时明确回错,界面保留原文
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        const raw = typeof msg.text === "string" ? msg.text : "";
        const cot = this.hub.cotTranslation;
        if (!cot.available) {
          this.post({ kind: "reasoningTranslation", requestId, ok: false, error: t("reasoning.translateUnavailable") });
          break;
        }
        if (!raw.trim()) {
          this.post({ kind: "reasoningTranslation", requestId, ok: false, error: t("reasoning.translateEmpty") });
          break;
        }
        const max = cot.maxTextChars > 0 ? cot.maxTextChars : 4000;
        const text = raw.length > max ? raw.slice(0, max) : raw;
        try {
          const translated = await this.hub.client.cotTranslationTranslate({
            text,
            targetLanguage: cot.targetLanguage || "auto",
            ...(current ? { sessionId: current } : {}),
          });
          this.post({
            kind: "reasoningTranslation",
            requestId,
            ok: true,
            text: typeof translated === "string" ? translated : "",
            truncated: text.length < raw.length,
          });
        } catch (error) {
          this.post({ kind: "reasoningTranslation", requestId, ok: false, error: String(error) });
        }
        break;
      }
      case "setStepCollapse": {
        // 工作步骤自动收起时机(写入 dsh.stepCollapse,全局):end / next / never
        const raw = msg.stepCollapse;
        if (raw === "end" || raw === "next" || raw === "never") {
          try {
            await vscode.workspace.getConfiguration("dsh").update("stepCollapse", raw, vscode.ConfigurationTarget.Global);
          } catch (error) {
            console.warn("[dsh] dsh.stepCollapse not registered, keeping the in-session choice:", error);
          }
          this.post({ kind: "composerPrefs", value: this.composerPrefs() });
        }
        break;
      }
      case "setSendKey": {
        // 输入框胶囊 / 头部按钮切换发送快捷键(写入 dsh.sendKey,全局)
        const raw = msg.sendKey;
        if (raw === "enter" || raw === "ctrl-enter" || raw === "shift-enter") {
          try {
            await vscode.workspace.getConfiguration("dsh").update("sendKey", raw, vscode.ConfigurationTarget.Global);
          } catch (error) {
            // 配置未注册(旧版本扩展 / 开发宿主未重载):仍把选择下发给 webview,本次会话生效
            console.warn("[dsh] dsh.sendKey not registered, keeping the in-session choice:", error);
          }
          this.post({ kind: "composerPrefs", value: this.composerPrefs() });
        }
        break;
      }
      case "setUiFontFamily": {
        // 输入区字体(写入 dsh.uiFontFamily,全局);空串 = 跟随 VS Code 界面字体
        const value = typeof msg.value === "string" ? msg.value.trim() : "";
        try {
          await vscode.workspace.getConfiguration("dsh").update("uiFontFamily", value, vscode.ConfigurationTarget.Global);
        } catch (error) {
          console.warn("[dsh] dsh.uiFontFamily not registered, keeping the in-session value:", error);
        }
        this.post({ kind: "composerPrefs", value: this.composerPrefs() });
        break;
      }
      case "setAutoCollapseProducedFiles": {
        // 产物文件列表是否默认折叠(写入 dsh.autoCollapseProducedFiles,全局)
        const value = msg.value === true;
        try {
          await vscode.workspace.getConfiguration("dsh").update("autoCollapseProducedFiles", value, vscode.ConfigurationTarget.Global);
        } catch (error) {
          console.warn("[dsh] dsh.autoCollapseProducedFiles not registered, keeping the in-session value:", error);
        }
        this.post({ kind: "composerPrefs", value: this.composerPrefs() });
        break;
      }
      case "setAgentDirs": {
        // 从设置面板切换模型配置兼容扫描开关(写入 dsh.agentConfigDirs,全局)
        const value = msg.value;
        if (value && typeof value === "object") {
          const next = {
            claude: value.claude !== false,
            codex: value.codex !== false,
            githubCopilot: value.githubCopilot !== false,
            dshUserSkills: value.dshUserSkills !== false,
          };
          try {
            await vscode.workspace.getConfiguration("dsh").update("agentConfigDirs", next, vscode.ConfigurationTarget.Global);
          } catch (error) {
            // 配置未注册(旧版本扩展 / 开发宿主未重载):回退到扩展全局状态存储,开关依然生效
            console.warn("[dsh] dsh.agentConfigDirs not registered, falling back to globalState:", error);
            await this.ctx.globalState.update("dsh.agentConfigDirs", next);
          }
          this.post({ kind: "agentDirs", value: next });
          void this.rescanAgentConfigs();
        }
        break;
      }
      case "credentialSet": {
        if (typeof msg.ref === "string" && typeof msg.value === "string") {
          try {
            await this.hub.credentialsSet(msg.ref, msg.value);
            this.post({ kind: "credentialChanged", ref: msg.ref, set: true });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.credentialFailed", { ref: msg.ref, error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "credentialUnset": {
        if (typeof msg.ref === "string") {
          try {
            await this.hub.credentialsUnset(msg.ref);
            this.post({ kind: "credentialChanged", ref: msg.ref, set: false });
          } catch (error) {
            this.post({ kind: "notice", message: t("notice.credentialFailed", { ref: msg.ref, error: String(error) }), level: "error" });
          }
        }
        break;
      }
      case "credentialsState": {
        if (Array.isArray(msg.refs)) {
          try {
            const value = await this.hub.credentialsDescribe(msg.refs.slice(0, 50));
            this.post({ kind: "credentialsState", requestId: msg.requestId, value });
          } catch (error) {
            this.post({ kind: "credentialsState", requestId: msg.requestId, value: null, error: String(error) });
          }
        }
        break;
      }
      case "llmInfo": {
        try {
          const [providers, models] = await Promise.all([this.hub.llmProviders(), this.hub.llmModels()]);
          this.post({ kind: "llmInfo", requestId: msg.requestId, providers, models });
        } catch (error) {
          this.post({ kind: "llmInfo", requestId: msg.requestId, error: String(error) });
        }
        break;
      }
      case "discoverModels": {
        if (typeof msg.settingsNs === "string") {
          try {
            const value = await this.hub.llmDiscoverModels({
              settingsNs: msg.settingsNs,
              ...(typeof msg.provider === "string" ? { provider: msg.provider } : {}),
              ...(typeof msg.baseURL === "string" && msg.baseURL ? { baseURL: msg.baseURL } : {}),
              ...(typeof msg.api === "string" && msg.api ? { api: msg.api } : {}),
              ...(typeof msg.apiKey === "string" && msg.apiKey ? { apiKey: msg.apiKey } : {}),
            });
            this.post({ kind: "discoveredModels", requestId: msg.requestId, value });
          } catch (error) {
            this.post({ kind: "discoveredModels", requestId: msg.requestId, value: null, error: String(error) });
          }
        }
        break;
      }
      case "revealInExplorer": {
        if (typeof msg.path === "string" && msg.path) {
          try {
            await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(msg.path));
          } catch {
            // 无原生揭示能力则跳过
          }
        }
        break;
      }
      case "startServer":
        this.post({ kind: "status", status: { ...this.hub.status, serverStarting: true } });
        const result = await this.hub.ensureReady();
        if (!result.ok) {
          this.post({ kind: "notice", message: result.message ?? t("notice.serverStartFailed"), level: "error" });
        }
        await this.pushFullState();
        break;
      case "openBrowser":
        await vscode.env.openExternal(vscode.Uri.parse(this.dshUrl()));
        break;
      default:
        break;
    }
  }

  private dshUrl(): string {
    return vscode.workspace.getConfiguration("dsh").get<string>("url", "http://127.0.0.1:3080");
  }

  /** 当前工作区文件夹路径(会话下拉按目录过滤用);未打开文件夹时为 null。 */
  private workspaceFolder(): string | null {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  }

  /** 执行一条斜杠命令并给出结果提示;命令自身的结果文本(如 /rollback 回退摘要)透传到 notice。 */
  private async runCommandAndNotify(
    sessionId: string,
    line: string,
    images: { mediaType: string; data: string; name?: string }[] = [],
  ): Promise<{ outcome: "executed" | "unmatched" | "unavailable"; execution?: CommandExecutionView }> {
    const name = line.trim().split(/\s+/)[0] ?? line;
    let result: { outcome: "executed" | "unmatched" | "unavailable"; execution?: CommandExecutionView };
    try {
      result = await this.hub.runCommandLine(sessionId, line, images);
    } catch (error) {
      // 网关明确拒绝(如回合运行中 /permission 等命令被拒):给用户明确反馈,绝不静默/排队
      const code = error instanceof DshApiError ? error.code : "";
      const detail = error instanceof Error ? error.message : String(error);
      if (code === "session/agent-busy") {
        this.post({ kind: "notice", message: t("notice.permissionBusy", { line: name.replace("/", "") }), level: "warning" });
      } else {
        this.post({ kind: "notice", message: `${line} 执行失败: ${code ? `${code}: ` : ""}${detail}`, level: "error" });
      }
      return { outcome: "unavailable" };
    }
    const outcome = result.outcome;
    if (outcome === "executed") {
      if (name === "/permission") {
        this.post({ kind: "notice", message: t("notice.permissionSet", { preset: line.trim().split(/\s+/)[1] ?? "" }), level: "info" });
      } else if (name === "/compact" && result.execution?.result?.kind !== "error") {
        // 压缩上下文:进度与结果由对话内的压缩命令行呈现(网页端同款),
        // 等待期间(数十秒)不再追加"已执行 /compact"toast;失败仍照常提示
      } else {
        const commandText = result.execution?.result?.text;
        const message = commandText ? `${t("notice.commandExecuted", { line })}\n${commandText}` : t("notice.commandExecuted", { line });
        this.post({ kind: "notice", message, level: result.execution?.result.kind === "error" ? "error" : "info" });
      }
    } else if (outcome === "unmatched") {
      this.post({ kind: "notice", message: t("notice.commandUnmatched", { line }), level: "error" });
    } else {
      if (name === "/permission") {
        // 权限切换不可用:带引导的操作提示(可跳转到"默认权限预设"设置)
        this.post({ kind: "permissionUnavailable", preset: line.trim().split(/\s+/)[1] ?? "" });
      } else {
        this.post({ kind: "notice", message: t("notice.commandUnavailable", { line }), level: "error" });
      }
    }
    return result;
  }

  /** 用户配置的语言偏好(auto / zh-cn / en …)。 */
  private languagePref(): string {
    return vscode.workspace.getConfiguration("dsh").get<string>("language", "auto");
  }

  /** 扫描目录开关(dsh.agentConfigDirs):默认全部勾选(全部扫描);配置未注册时回退扩展全局状态。 */
  private agentDirsConfig(): { claude: boolean; codex: boolean; githubCopilot: boolean; dshUserSkills: boolean } {
    const cfg = vscode.workspace.getConfiguration("dsh").get<{ claude?: boolean; codex?: boolean; githubCopilot?: boolean; dshUserSkills?: boolean }>("agentConfigDirs", {});
    const fallback = this.ctx.globalState.get<{ claude?: boolean; codex?: boolean; githubCopilot?: boolean; dshUserSkills?: boolean }>("dsh.agentConfigDirs");
    const pick = (v: boolean | undefined, f: boolean | undefined) => v ?? f ?? true;
    return {
      claude: pick(cfg?.claude, fallback?.claude),
      codex: pick(cfg?.codex, fallback?.codex),
      githubCopilot: pick(cfg?.githubCopilot, fallback?.githubCopilot),
      dshUserSkills: pick(cfg?.dshUserSkills, fallback?.dshUserSkills),
    };
  }

  /** 按当前开关重新扫描模型配置兼容目录并推送前端。 */
  private async rescanAgentConfigs() {
    const empty = { claudeMd: false, commands: [], skills: [], codexConfig: false, codexSkills: [], copilotInstructions: null, copilotInstructionFiles: [], copilotAgents: [], copilotPrompts: [], dshSkills: [], dshAgents: [], dshMemory: [] };
    try {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      const value = folder ? await scanAgentConfigs(folder, this.agentDirsConfig()) : empty;
      this.post({ kind: "claudeConfig", value });
    } catch (error) {
      this.post({ kind: "claudeConfig", value: empty, error: String(error) });
    }
  }

  /** 把附件(文件内容 / 文件夹清单)拼进消息上下文。 */
  /** 展开消息中的 @智能体名 提及:匹配项目智能体(.dsh/agent + .github/agents),返回注入正文与清理后的消息。 */
  private async composeAgentMentions(text: string): Promise<{ agentParts: string; text: string } | undefined> {
    const tokens = [...text.matchAll(/@([A-Za-z0-9][\w.-]*)/g)].map((m) => m[1]);
    if (tokens.length === 0) return undefined;
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!folder) return undefined;
    let known: { name: string; content: string }[] = [];
    try {
      const cfg = await scanAgentConfigs(folder, this.agentDirsConfig());
      known = [
        ...cfg.dshAgents,
        ...cfg.copilotAgents.map((a) => ({ name: a.name, content: a.content })),
      ];
    } catch {
      known = [];
    }
    const parts: string[] = [];
    let cleaned = text;
    for (const name of tokens) {
      const agent = known.find((a) => a.name === name);
      if (!agent) continue;
      cleaned = cleaned.replace(new RegExp(`@${escapeRegExp(name)}`, "g"), "");
      parts.push(`**智能体 ${agent.name}**\n${agent.content}`);
    }
    if (parts.length === 0) return undefined;
    return { agentParts: parts.join("\n\n"), text: cleaned.trim() };
  }

  /** 会话 → 宿主已注册技能名(小写)集合;本地扫描技能与宿主重名时由宿主展开,不重复注入。 */
  private readonly hostSkillNames = new Map<string, Set<string>>();

  /**
   * 展开消息中的 /技能名 token:匹配本地扫描技能(.claude/.codex skills)且非宿主注册技能时,
   * 注入技能正文并移除 token(与 @智能体提及同机制);宿主注册技能由 pre-step 边界展开,跳过。
   */
  private async composeSkillTokens(sessionId: string, text: string): Promise<{ parts: string; text: string } | undefined> {
    const tokens = [...text.matchAll(/\/([A-Za-z0-9][\w.-]*)/g)].map((m) => m[1]);
    if (tokens.length === 0) return undefined;
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!folder) return undefined;
    let hostNames = this.hostSkillNames.get(sessionId);
    if (!hostNames) {
      try {
        const res = await this.hub.getSkills(sessionId);
        hostNames = new Set((res?.skills ?? []).map((s) => s.name.toLowerCase()));
      } catch {
        hostNames = new Set();
      }
      this.hostSkillNames.set(sessionId, hostNames);
    }
    let known: { name: string; content: string }[] = [];
    try {
      const cfg = await scanAgentConfigs(folder, this.agentDirsConfig());
      known = [...cfg.skills, ...cfg.codexSkills];
    } catch {
      known = [];
    }
    const parts: string[] = [];
    let cleaned = text;
    for (const name of tokens) {
      if (hostNames.has(name.toLowerCase())) continue; // 宿主会展开,不重复注入
      const skill = known.find((s) => s.name === name);
      if (!skill) continue;
      cleaned = cleaned.replace(new RegExp(`/${escapeRegExp(name)}`, "g"), "");
      parts.push(`**技能 ${skill.name}**\n${skill.content}`);
    }
    if (parts.length === 0) return undefined;
    return { parts: parts.join("\n\n"), text: cleaned.trim() };
  }

  /**
   * 附件正文里出现 `dsh-session:` 字面量时打断 scheme(插入 U+200B,视觉一致)。
   *
   * 原因:主机的 prompt 预处理会把整段文本里的 `@[x](dsh-session:…)` / 裸 `dsh-session:…`
   * 都当成会话引用解析,遇到非规范载荷(例如文档里写的占位示例 `dsh-session:…`)会抛
   * `invalid session reference URI` 并让整个回合失败(已用隔离 0.1.5 服务器复现)。
   * 附件内容属于"文件内容"而不是"用户输入的引用":其中的引用本就不该被展开为快照上下文,
   * 因此这里统一打断,既避免回合失败,也避免误把文档示例当成真实引用。
   */
  private escapeSessionRefsInAttachment(content: string): string {
    return content.replace(/dsh-session:/g, "dsh-\u200Bsession:");
  }

  private async composeWithAttachments(text: string, attachments?: { kind: "file" | "folder"; path: string }[], agentParts?: string): Promise<string> {
    const list = (attachments ?? []).slice(0, 10);
    if (list.length === 0 && !agentParts) return text;
    const parts: string[] = [];
    if (agentParts) parts.push(this.escapeSessionRefsInAttachment(agentParts));
    let total = 0;
    const MAX_TOTAL = 150_000;
    const MAX_FILE = 100_000;
    for (const a of list) {
      try {
        if (a.kind === "file") {
          const stat = await vscode.workspace.fs.stat(vscode.Uri.file(a.path));
          if (stat.size > 2 * 1024 * 1024) {
            parts.push(`**文件 ${a.path}**(超过 2MB,未读取内容)`);
            continue;
          }
          const raw = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(a.path))).toString("utf8");
          const content = raw.slice(0, MAX_FILE) + (raw.length > MAX_FILE ? `\n…(已截断,共 ${raw.length} 字符)` : "");
          parts.push(`**文件 ${a.path}**\n\`\`\`\n${this.escapeSessionRefsInAttachment(content)}\n\`\`\``);
        } else {
          const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(a.path));
          const lines = entries.slice(0, 200).map(([name, type]) => `- ${name}${type === vscode.FileType.Directory ? "/" : ""}`);
          parts.push(`**文件夹 ${a.path}**(顶层 ${entries.length} 项)\n${lines.join("\n")}`);
        }
      } catch (error) {
        parts.push(`**${a.path}**: 读取失败(${String(error)})`);
      }
      total = parts.reduce((n, p) => n + p.length, 0);
      if (total > MAX_TOTAL) break;
    }
    if (parts.length === 0) return text;
    return `【附加文件/文件夹】\n${parts.join("\n\n")}\n\n【用户消息】\n${text}`;
  }

  private post(message: unknown) {
    void this.sink.webview.postMessage(message);
  }

  private log(line: string) {
    this.sink.log?.(line);
  }

  private cssCache: string | undefined;

  /** 内联样式表:直接把 chat.css 嵌入 <style>,避免 link 加载失败导致"无样式"。 */
  private css(): string {
    if (this.cssCache === undefined) {
      try {
        this.cssCache = readFileSync(vscode.Uri.joinPath(this.ctx.extensionUri, "media", "chat.css").fsPath, "utf8");
      } catch {
        this.cssCache = "";
      }
    }
    return this.cssCache;
  }

  private html(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, "dist", "webview", "ui.js"));
    const csp = [
      "default-src 'none'",
      "img-src ${webview.cspSource} data:",
      "style-src 'unsafe-inline'",
      `script-src 'nonce-${nonce}'`,
      "worker-src ${webview.cspSource}",
      "font-src ${webview.cspSource}",
    ].join("; ");
    const lang = effectiveLanguage();
    const htmlLang = lang === "zh-cn" ? "zh-CN" : lang === "zh-tw" ? "zh-TW" : lang;
    const htmlDir = lang === "ar" ? "rtl" : "ltr";
    return `<!DOCTYPE html>
<html lang="${htmlLang}" dir="${htmlDir}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
${this.css()}
  </style>
  <title>DSH Chat</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) text += possible.charAt(Math.floor(Math.random() * possible.length));
  return text;
}

/** 是否为斜杠命令行(与宿主拦截规则一致:纯文本、以 /命令名 开头)。 */
function isCommandLine(text: string): boolean {
  return /^\/[a-zA-Z][\w-]*(\s.*)?$/.test(text.trim());
}

/** 是否为绝对路径(Windows 盘符 / UNC / POSIX 根)。 */
function isAbsolutePath(p: string): boolean {
  return isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

/**
 * 目标类命令失败但"目标已不存在"的错误(宿主已结束/清空,或本地投影过期)。
 * 这类失败按"已结束"处理并刷新投影,不要把红色错误抛给用户。
 */
function isGoalGoneError(error: unknown): boolean {
  const code = error instanceof DshApiError ? error.code : "";
  const message = error instanceof Error ? error.message : String(error);
  return /no current goal|goal[-_/\s]?not[-_\s]?found|no active goal|goal[-_/\s]?missing/i.test(`${code} ${message}`);
}

/** 正文内联图片支持的类型(按扩展名判定;data URL 的 mime 直接取自这里)。 */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

/** 扫描工作区的智能体/技能配置:.claude(命令与技能)、.codex(技能与配置)、.github(Copilot 指令/智能体/提示词)、.dsh(自身约定:agent / skills / memory)。 */
async function scanAgentConfigs(
  folder: vscode.Uri,
  dirs: { claude: boolean; codex: boolean; githubCopilot: boolean },
): Promise<{
  claudeMd: boolean;
  commands: { name: string; content: string }[];
  skills: { name: string; content: string }[];
  codexConfig: boolean;
  codexSkills: { name: string; content: string }[];
  copilotInstructions: string | null;
  copilotInstructionFiles: { name: string; content: string }[];
  copilotAgents: { name: string; content: string }[];
  copilotPrompts: { name: string; content: string }[];
  dshSkills: { name: string; content: string }[];
  dshAgents: { name: string; description?: string; content: string; path: string }[];
  dshMemory: { name: string; content: string; path: string }[];
}> {
  const result = {
    claudeMd: false,
    commands: [] as { name: string; content: string }[],
    skills: [] as { name: string; content: string }[],
    codexConfig: false,
    codexSkills: [] as { name: string; content: string }[],
    copilotInstructions: null as string | null,
    copilotInstructionFiles: [] as { name: string; content: string }[],
    copilotAgents: [] as { name: string; content: string }[],
    copilotPrompts: [] as { name: string; content: string }[],
    dshSkills: [] as { name: string; content: string }[],
    dshAgents: [] as { name: string; description?: string; content: string; path: string }[],
    dshMemory: [] as { name: string; content: string; path: string }[],
  };
  const exists = async (uri: vscode.Uri) => {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  };
  const readText = async (uri: vscode.Uri, cap = 20_000): Promise<string> => {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > 2 * 1024 * 1024) return "";
      const raw = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
      return raw.slice(0, cap);
    } catch {
      return "";
    }
  };
  const scanSkillDirs = async (dir: vscode.Uri, cap = 8_000): Promise<{ name: string; content: string }[]> => {
    const out: { name: string; content: string }[] = [];
    if (!(await exists(dir))) return out;
    try {
      const entries = await vscode.workspace.fs.readDirectory(dir);
      for (const [name, type] of entries.slice(0, 20)) {
        if (type !== vscode.FileType.Directory) continue;
        const content = await readText(vscode.Uri.joinPath(dir, name, "SKILL.md"), cap);
        if (content) out.push({ name, content });
      }
    } catch {
      // 忽略
    }
    return out;
  };
  // 智能体定义扫描(.dsh/agent/*.md):按行业约定解析 front matter(name/description),正文供 @提及注入
  const scanAgentFiles = async (dir: vscode.Uri, cap = 20_000): Promise<{ name: string; description?: string; content: string; path: string }[]> => {
    const out: { name: string; description?: string; content: string; path: string }[] = [];
    if (!(await exists(dir))) return out;
    try {
      const entries = await vscode.workspace.fs.readDirectory(dir);
      for (const [fileName, type] of entries.slice(0, 30)) {
        if (type !== vscode.FileType.File || !fileName.endsWith(".md")) continue;
        const fileUri = vscode.Uri.joinPath(dir, fileName);
        const raw = await readText(fileUri, cap);
        if (!raw) continue;
        const parsed = parseAgentFrontMatter(raw, fileName.replace(/\.md$/, ""));
        out.push({ name: parsed.name, ...(parsed.description ? { description: parsed.description } : {}), content: parsed.body, path: fileUri.fsPath });
      }
    } catch {
      // 忽略
    }
    return out;
  };
  const scanMdFiles = async (dir: vscode.Uri, suffix = ".md", cap = 20_000): Promise<{ name: string; content: string; path: string }[]> => {
    const out: { name: string; content: string; path: string }[] = [];
    if (!(await exists(dir))) return out;
    try {
      const entries = await vscode.workspace.fs.readDirectory(dir);
      for (const [name, type] of entries.slice(0, 30)) {
        if (type !== vscode.FileType.File || !name.endsWith(suffix)) continue;
        const fileUri = vscode.Uri.joinPath(dir, name);
        const content = await readText(fileUri, cap);
        if (content) out.push({ name: name.replace(new RegExp(`${suffix.replace(".", "\\.")}$`), ""), content, path: fileUri.fsPath });
      }
    } catch {
      // 忽略
    }
    return out;
  };

  // CLAUDE.md / AGENTS.md(工作区根,DSH 核心自动加载;这里仅报告存在性)
  // 每个工具的开关同时控制「项目目录 + 用户全局目录」:禁用后两者都不再读取/展示
  const home = process.env.USERPROFILE ?? homedir();
  const homeUri = vscode.Uri.file(home);

  if (dirs.claude) {
    result.claudeMd = (await exists(vscode.Uri.joinPath(folder, "CLAUDE.md"))) || (await exists(vscode.Uri.joinPath(folder, "AGENTS.md")));
    // .claude/commands/*.md + .claude/skills/*/SKILL.md(项目 + 用户全局 ~/.claude)
    result.commands = await scanMdFiles(vscode.Uri.joinPath(folder, ".claude", "commands"));
    result.skills = await scanSkillDirs(vscode.Uri.joinPath(folder, ".claude", "skills"));
    result.commands.push(...(await scanMdFiles(vscode.Uri.joinPath(homeUri, ".claude", "commands"))));
    result.skills.push(...(await scanSkillDirs(vscode.Uri.joinPath(homeUri, ".claude", "skills"))));
  }

  if (dirs.codex) {
    // .codex:config.toml 存在性 + skills(项目 + 用户全局 ~/.codex)
    result.codexConfig = (await exists(vscode.Uri.joinPath(folder, ".codex", "config.toml"))) || (await exists(vscode.Uri.joinPath(homeUri, ".codex", "config.toml")));
    result.codexSkills = await scanSkillDirs(vscode.Uri.joinPath(folder, ".codex", "skills"));
    result.codexSkills.push(...(await scanSkillDirs(vscode.Uri.joinPath(homeUri, ".codex", "skills"))));
  }

  if (dirs.githubCopilot) {
    // .github(Copilot):copilot-instructions.md / instructions/*.md / agents/*.md / prompts/*.prompt.md(项目 + 用户全局 ~/.github)
    const copilotInstructionsUri = vscode.Uri.joinPath(folder, ".github", "copilot-instructions.md");
    if (await exists(copilotInstructionsUri)) {
      const content = await readText(copilotInstructionsUri, 12_000);
      if (content) result.copilotInstructions = content;
    }
    result.copilotInstructionFiles = await scanMdFiles(vscode.Uri.joinPath(folder, ".github", "instructions"));
    result.copilotAgents = await scanMdFiles(vscode.Uri.joinPath(folder, ".github", "agents"));
    result.copilotPrompts = await scanMdFiles(vscode.Uri.joinPath(folder, ".github", "prompts"), ".prompt.md");
    const homeInstructions = vscode.Uri.joinPath(homeUri, ".github", "copilot-instructions.md");
    if (result.copilotInstructions === null && (await exists(homeInstructions))) {
      const content = await readText(homeInstructions, 12_000);
      if (content) result.copilotInstructions = content;
    }
    result.copilotInstructionFiles.push(...(await scanMdFiles(vscode.Uri.joinPath(homeUri, ".github", "instructions"))));
    result.copilotAgents.push(...(await scanMdFiles(vscode.Uri.joinPath(homeUri, ".github", "agents"))));
    result.copilotPrompts.push(...(await scanMdFiles(vscode.Uri.joinPath(homeUri, ".github", "prompts"), ".prompt.md")));
  }

  // .dsh 自身约定(始终扫描,与计划文件同级):项目级智能体 .dsh/agent/*.md、技能 .dsh/skills/*/SKILL.md、记忆 .dsh/memory/*.md
  result.dshSkills = await scanSkillDirs(vscode.Uri.joinPath(folder, ".dsh", "skills"));
  result.dshAgents = await scanAgentFiles(vscode.Uri.joinPath(folder, ".dsh", "agent"));
  result.dshMemory = await scanMdFiles(vscode.Uri.joinPath(folder, ".dsh", "memory"));

  return result;
}
