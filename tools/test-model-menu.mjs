/**
 * 模型菜单 / 权限下拉与网页端 0.4 对齐回归:
 *  - 模型目录角标(含本地化)、默认推理等级、DeepSeek 路由隐藏 Off、目录外当前选择不伪造条目
 *  - 自动审查选项、EXP 标记、风险确认与目录刷新
 *
 * 运行:node tools/test-model-menu.mjs(需先构建 dist/webview/ui.js)
 */
import fs from "node:fs";
import { JSDOM } from "jsdom";

const bundle = fs.readFileSync("dist/webview/ui.js", "utf8");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const efforts = [
  { id: "off", name: "Off" },
  { id: "low", name: "Low" },
  { id: "high", name: "High" },
  { id: "max", name: "Max" },
];

const models = {
  current: { provider: "deepseek-account", model: "deepseek-flash" },
  routable: true,
  failures: [],
  groups: [
    {
      id: "deepseek-account",
      name: "DeepSeek Account",
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek-V4.1-Flash",
          badge: { text: { en: "1214", zh: "1214" }, tone: "info" },
          reasoning: { defaultEffort: "high", efforts },
        },
        {
          id: "deepseek-v4-pro",
          name: "DeepSeek-V4-Pro",
          reasoning: { defaultEffort: "high", efforts },
        },
      ],
    },
    {
      id: "third-party",
      name: "Third Party",
      models: [{ id: "model-x", name: "Model X", reasoning: { defaultEffort: "low", efforts } }],
    },
  ],
};

const permissions = {
  currentValue: "workspace-write",
  options: [
    { value: "read-only", name: "只读" },
    { value: "workspace-write", name: "工作区可写" },
    { value: "danger-full-access", name: "完全访问(危险)" },
    { value: "auto", name: "Auto review", description: "host description should be overridden" },
  ],
};

function boot({ lang = "zh-cn", modelValue = models, permissionValue = permissions } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="app"></div></body></html>', {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    url: "https://localhost/",
  });
  const { window } = dom;
  const sent = [];
  window.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => undefined });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
  window.cancelAnimationFrame = (id) => clearTimeout(id);
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  window.eval(bundle);
  const dispatch = (data) => window.dispatchEvent(new window.MessageEvent("message", { data }));
  dispatch({
    kind: "init",
    lang,
    sessions: [{ sessionId: "s", title: "t", running: false, blank: false, updatedAt: Date.now() }],
    current: "s",
    running: false,
    events: [],
    permissions: permissionValue,
  });
  dispatch({ kind: "models", sessionId: "s", value: modelValue });
  return { window, document: window.document, sent, dispatch };
}

const texts = (nodes) => [...nodes].map((n) => n.textContent ?? "");

{
  const { document, sent } = boot();
  const badge = document.querySelector(".model-pill-badge-slot .model-badge");
  check("收起态显示模型目录角标", badge?.textContent === "1214", badge?.textContent ?? "missing");
  check("收起态模型名使用目录显示名", document.querySelector(".model-pill-model")?.textContent === "DeepSeek-V4.1-Flash", document.querySelector(".model-pill-model")?.textContent);
  check("收起态显示模型默认推理等级", document.querySelector(".model-pill-effort")?.textContent === "High", document.querySelector(".model-pill-effort")?.textContent);
  check("有默认等级时不显示「默认」占位", document.querySelector(".model-pill-sep")?.hidden === false, String(document.querySelector(".model-pill-sep")?.hidden));

  document.querySelector(".model-pill-head")?.click();
  const rows = [...document.querySelectorAll(".model-pill-item")];
  check("多提供方按组显示标题", texts(document.querySelectorAll(".model-pill-group-label")).join("|") === "DeepSeek Account|Third Party", texts(document.querySelectorAll(".model-pill-group-label")).join("|"));
  check("菜单行显示模型名与角标", rows[0]?.querySelector(".model-pill-item-text")?.textContent === "DeepSeek-V4.1-Flash" && rows[0]?.querySelector(".model-badge")?.textContent === "1214", rows[0]?.textContent);
  const thinks = texts(document.querySelectorAll(".think-opt"));
  check("DeepSeek 路由隐藏 Off,显示实际等级", thinks.join("|") === "Low|High|Max", thinks.join("|"));
  check("默认等级 High 被设为当前项", document.querySelector(".think-opt.active")?.textContent === "High", document.querySelector(".think-opt.active")?.textContent);

  rows[1]?.click();
  const select = sent.findLast((m) => m.kind === "selectModel");
  check("选择模型走目录 provider/model 且清掉旧等级", select?.provider === "deepseek-account" && select?.model === "deepseek-v4-pro" && !("effort" in (select ?? {})), JSON.stringify(select));
}

{
  const { document } = boot({
    modelValue: {
      ...models,
      current: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" },
      groups: [models.groups[0]],
    },
  });
  check("目录外当前选择显示「请选择模型」", document.querySelector(".model-pill-model")?.textContent === "请选择模型", document.querySelector(".model-pill-model")?.textContent);
  check("目录外当前选择不显示推理等级", document.querySelector(".model-pill-effort")?.textContent === "", document.querySelector(".model-pill-effort")?.textContent);
  document.querySelector(".model-pill-head")?.click();
  const rows = [...document.querySelectorAll(".model-pill-item")];
  check("不再把原始 current 伪造为额外菜单项", rows.length === 2 && !rows.some((row) => row.textContent?.trim() === "deepseek-flash"), rows.map((r) => r.textContent).join("|"));
  check("未选中目录项时无勾选", document.querySelectorAll(".model-pill-item-check").length === 0);
  check("未选中目录项时隐藏等级区", document.querySelector(".mpp-think")?.hidden === true);
}

{
  const localized = boot({
    lang: "zh-tw",
    modelValue: {
      ...models,
      groups: [{ ...models.groups[0], models: [{ ...models.groups[0].models[0], badge: { text: { en: "1214", zh: "12月14日" }, tone: "info" } }] }],
    },
  });
  check("角标多语言文案按界面语言解析", localized.document.querySelector(".model-pill-badge-slot .model-badge")?.textContent === "12月14日", localized.document.querySelector(".model-pill-badge-slot .model-badge")?.textContent);
}

{
  const { document, sent } = boot();
  const pill = document.querySelector(".permission-pill-head");
  pill?.click();
  check("展开权限下拉时请求刷新目录", sent.some((m) => m.kind === "refreshPermissions"), JSON.stringify(sent.map((m) => m.kind)));
  const auto = [...document.querySelectorAll(".pp-opt")].find((row) => row.querySelector(".pp-opt-name")?.textContent?.includes("自动审查"));
  check("自动审查选项显示中文标签", !!auto, document.querySelector(".permission-pill-list")?.textContent);
  check("自动审查选项带 EXP 标记", auto?.querySelector(".perm-exp")?.textContent === "EXP", auto?.textContent);
  check("自动审查使用本地化说明", auto?.querySelector(".pp-opt-desc")?.textContent?.includes("自动审查不使用沙箱"), auto?.querySelector(".pp-opt-desc")?.textContent);

  auto?.click();
  check("选择自动审查先弹出风险确认", document.querySelector(".dialog-overlay")?.hidden === false && document.querySelector(".dialog-title")?.textContent === "启用自动审查", document.querySelector(".dialog-title")?.textContent);
  check("确认前不发送 permission", !sent.some((m) => m.kind === "permission"), JSON.stringify(sent.map((m) => m.kind)));
  document.querySelector(".dialog-confirm")?.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const msg = sent.findLast((m) => m.kind === "permission");
  check("确认后发送 permission=auto", msg?.preset === "auto", JSON.stringify(msg));
  check("确认后权限胶囊显示自动审查", document.querySelector(".permission-pill-text")?.textContent === "自动审查", document.querySelector(".permission-pill-text")?.textContent);
}

{
  const { document, sent } = boot();
  document.querySelector(".permission-pill-head")?.click();
  const auto = [...document.querySelectorAll(".pp-opt")].find((row) => row.querySelector(".pp-opt-name")?.textContent?.includes("自动审查"));
  auto?.click();
  document.querySelector(".dialog-cancel")?.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  check("取消风险确认时不切换权限", !sent.some((m) => m.kind === "permission") && document.querySelector(".permission-pill-text")?.textContent === "工作区可写", JSON.stringify(sent.map((m) => m.kind)));
}

{
  const { document } = boot({
    modelValue: {
      ...models,
      current: { provider: "third-party", model: "model-x" },
      groups: [models.groups[0], models.groups[1]],
    },
    permissionValue: {
      currentValue: "workspace-write",
      options: permissions.options.filter((o) => o.value !== "auto"),
    },
  });
  document.querySelector(".model-pill-head")?.click();
  const thinks = texts(document.querySelectorAll(".think-opt"));
  const auto = [...document.querySelectorAll(".pp-opt")].find((row) => row.querySelector(".pp-opt-name")?.textContent?.includes("自动审查"));
  check("未启用自动审查插件时下拉不显示自动审查", !auto, document.querySelector(".permission-pill-list")?.textContent);
  check("第三方提供方保留 Off 等级", thinks.join("|") === "Off|Low|High|Max", thinks.join("|"));
  check("第三方提供方的默认等级 Low 为当前项", document.querySelector(".think-opt.active")?.textContent === "Low", document.querySelector(".think-opt.active")?.textContent);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (failed.length) console.log("失败:", failed.map((f) => f.name).join("; "));
process.exit(failed.length ? 1 : 0);
