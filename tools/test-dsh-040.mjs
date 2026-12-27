/**
 * DSH 0.4.0-rc.1 线协议适配回归(用假传输层验证,不依赖真实服务器):
 *  - session/page → session/events(老宿主回退)
 *  - session/modelCatalog → models/catalog(老宿主回退)
 *  - session/search → session/searchStream(帧收集、老宿主回退、索引不可用)
 *
 * 运行:node tools/test-dsh-040.mjs
 */
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

mkdirSync("tmp", { recursive: true });
await build({
  entryPoints: ["src/dsh/apiClient.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: "tmp/api-client-040-test.cjs",
  logLevel: "warning",
});
const require = createRequire(import.meta.url);
const { DshApiClient, DshApiError } = require("../tmp/api-client-040-test.cjs");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function makeClient(handler) {
  const client = new DshApiClient("http://127.0.0.1:1");
  const calls = [];
  client.request = async (method, args) => {
    calls.push({ method, args });
    return handler(method, args);
  };
  return { client, calls };
}

const unavailable = (method) => new DshApiError("method-unavailable", `该服务器未提供端点 ${method}(HTTP 404)`);

// 1. sessionHistory:0.4 直接走 session/events
{
  const { client, calls } = makeClient(async (method) => ({ records: [], cursor: 0, hasMore: false, via: method }));
  const value = await client.sessionHistory({ address: { kind: "session", sessionId: "s" }, maxMessages: 5 });
  check("sessionHistory 首选 session/events", calls.length === 1 && calls[0].method === "session/events" && calls[0].args.request.maxMessages === 5, JSON.stringify(calls));
  check("sessionHistory 返回数据不变", value.via === "session/events");
}

// 2. sessionHistory:0.4 端点在老宿主不可用时回退 session/page
{
  const { client, calls } = makeClient(async (method) => {
    if (method === "session/events") throw unavailable(method);
    return { records: [{ seq: 1 }], cursor: 1, hasMore: false };
  });
  const value = await client.sessionHistory({ address: { kind: "session", sessionId: "s" }, throughSeq: 3 });
  check("老宿主回退 session/page", calls.map((c) => c.method).join(",") === "session/events,session/page" && value.records.length === 1, calls.map((c) => c.method).join(","));
}

// 3. 非 404 错误不得错误回退
{
  const { client, calls } = makeClient(async (method) => {
    throw new DshApiError("gateway/arguments-invalid", "bad arguments");
  });
  let caught;
  try {
    await client.sessionHistory({ address: { kind: "session", sessionId: "s" } });
  } catch (e) {
    caught = e;
  }
  check("参数错误不触发回退", caught?.code === "gateway/arguments-invalid" && calls.length === 1, JSON.stringify(calls.map((c) => c.method)));
}

// 3b. 老宿主网关在错误码上带 gateway/ 前缀时也必须回退
{
  const { client, calls } = makeClient(async (method) => {
    if (method === "session/events") throw new DshApiError("gateway/method-unavailable", "active Service has no callable method");
    return { records: [{ seq: 2 }], cursor: 2, hasMore: false };
  });
  const value = await client.sessionHistory({ address: { kind: "session", sessionId: "s" }, throughSeq: 2 });
  check(
    "gateway/method-unavailable 回退 session/page",
    calls.map((c) => c.method).join(",") === "session/events,session/page" && value.records.length === 1,
    JSON.stringify(calls.map((c) => c.method)),
  );
}

// 3c. 未导出远端方法的网关错误同样回退
{
  const { client, calls } = makeClient(async (method) => {
    if (method === "session/events") {
      throw new DshApiError("gateway/invocation-unavailable", "typert gateway: session/events: no active Remote method exports this endpoint");
    }
    return { records: [], cursor: 0, hasMore: false };
  });
  await client.sessionHistory({ address: { kind: "session", sessionId: "s" } });
  check("gateway/invocation-unavailable 回退 session/page", calls.map((c) => c.method).join(",") === "session/events,session/page", JSON.stringify(calls.map((c) => c.method)));
}

// 3d. 服务临时不可用不能误判为端点不存在
{
  const { client, calls } = makeClient(async () => {
    throw new DshApiError("gateway/service-unavailable", "active Service is unavailable");
  });
  let caught;
  try {
    await client.sessionHistory({ address: { kind: "session", sessionId: "s" } });
  } catch (e) {
    caught = e;
  }
  check("服务暂时不可用不触发回退", caught?.code === "gateway/service-unavailable" && calls.length === 1, JSON.stringify(calls.map((c) => c.method)));
}

// 4. subagentHistory 同样使用 session/events + 地址
{
  const { client, calls } = makeClient(async (method) => ({ records: [], cursor: 0, hasMore: false }));
  await client.subagentHistory("parent", "child", "continuable", 9, 2, 10);
  const a = calls[0].args.request;
  check(
    "subagentHistory 走 session/events 且保留子代理地址",
    calls[0].method === "session/events" && a.address.kind === "subagent" && a.address.parentSessionId === "parent" && a.address.childSessionId === "child" && a.address.mode === "continuable" && a.throughSeq === 9 && a.beforeSeq === 2 && a.maxMessages === 10,
    JSON.stringify(a),
  );
}

// 5. 模型目录:models/catalog 映射 {current,routable,groups,failures}
{
  const catalog = {
    default: { provider: "p", model: "m", reasoningEffort: "high" },
    routableProviders: ["p"],
    groups: [{ name: "G", models: [{ provider: "p", model: "m" }] }],
    failures: [],
    auxiliarySlots: {},
    auxiliaryAutomatic: {},
  };
  const { client, calls } = makeClient(async (method) => {
    if (method === "models/catalog") return catalog;
    throw new Error("unexpected " + method);
  });
  const value = await client.sessionModels("s");
  check("sessionModels 走 models/catalog", calls.length === 1 && calls[0].method === "models/catalog", JSON.stringify(calls.map((c) => c.method)));
  check("模型映射正确", value.current.model === "m" && value.current.reasoningEffort === "high" && value.routable === true && value.groups.length === 1, JSON.stringify(value));
  const llm = await client.llmModels();
  check("llmModels 走 models/catalog 且返回 groups/failures", calls.length === 2 && llm.groups.length === 1 && Array.isArray(llm.failures), JSON.stringify(calls.map((c) => c.method)));
}

// 6. 模型目录:老宿主回退 session/modelCatalog
{
  const { client, calls } = makeClient(async (method) => {
    if (method === "models/catalog") throw unavailable(method);
    return { default: { provider: "old", model: "m" }, routableProviders: [], groups: [], failures: [] };
  });
  const value = await client.sessionModels("s");
  check("老宿主模型目录回退 session/modelCatalog", calls.map((c) => c.method).join(",") === "models/catalog,session/modelCatalog" && value.current.provider === "old", JSON.stringify(calls.map((c) => c.method)));
}

function fakeStreamClient(streamBehavior) {
  const { client, calls } = makeClient(async (method, args) => ({ via: method, args }));
  let cancelled = 0;
  client.openStream = (method, args, opts) => {
    calls.push({ method, args, stream: true });
    const handle = { cancel: () => { cancelled++; } };
    setTimeout(() => streamBehavior(opts), 0);
    return handle;
  };
  return { client, calls, get cancelled() { return cancelled; } };
}

// 7. searchStream:收集 matches 帧直到 done
{
  const s = fakeStreamClient((opts) => {
    opts.onItem({ type: "matches", items: [{ sessionId: "a", snippet: "one" }] });
    opts.onItem({ type: "matches", items: [{ sessionId: "b", snippet: "two" }, { sessionId: "c", snippet: "three" }] });
    opts.onItem({ type: "done", hasMore: true, available: true, complete: false });
  });
  const value = await s.client.searchSessions("hello");
  check(
    "searchStream 收集所有 matches 帧",
    value.items.length === 3 && value.items[0].sessionId === "a" && value.items[2].sessionId === "c" && value.hasMore === true,
    JSON.stringify(value),
  );
  check("searchStream 调用 session/searchStream 并结束取消", s.calls[0].method === "session/searchStream" && s.calls[0].args.request.query === "hello" && s.cancelled === 1, JSON.stringify(s.calls) + " cancelled=" + s.cancelled);
}

// 8. searchStream:done.available=false → 搜索不可用,不误判为成功也不回退老端点
{
  const s = fakeStreamClient((opts) => {
    opts.onItem({ type: "done", hasMore: false, available: false, complete: false });
  });
  let caught;
  try {
    await s.client.searchSessions("hello");
  } catch (e) {
    caught = e;
  }
  check("索引不可用时返回明确错误", caught?.code === "search/unavailable", `${caught?.code} ${caught?.message}`);
  check("索引不可用时不回退 session/search", s.calls.length === 1 && s.calls[0].method === "session/searchStream", JSON.stringify(s.calls.map((c) => c.method)));
}

// 9. searchSessions:老宿主无 searchStream → 回退 session/search
{
  const s = fakeStreamClient((opts) => {
    opts.onError(Object.assign(unavailable("session/searchStream"), { details: undefined }));
  });
  s.client.request = async (method, args) => {
    s.calls.push({ method, args });
    return { via: method, items: [{ sessionId: "old", snippet: "legacy" }], hasMore: false };
  };
  const value = await s.client.searchSessions("hello");
  check(
    "老宿主搜索回退 session/search",
    s.calls.some((c) => c.method === "session/searchStream") && s.calls.some((c) => c.method === "session/search") && value.items[0].sessionId === "old",
    JSON.stringify(s.calls.map((c) => c.method)),
  );
}

// 9b. 老宿主对未导出的流式方法返回 gateway/invocation-unavailable → 也必须回退
{
  const s = fakeStreamClient((opts) => {
    opts.onError({
      code: "gateway/invocation-unavailable",
      message: "typert gateway: session/searchStream: no active Remote method exports this endpoint",
      details: {},
    });
  });
  s.client.request = async (method, args) => {
    s.calls.push({ method, args });
    return { via: method, items: [{ sessionId: "old-gateway", snippet: "legacy" }], hasMore: false };
  };
  const value = await s.client.searchSessions("hello");
  check(
    "旧宿主流式端点未导出时回退 session/search",
    s.calls.some((c) => c.method === "session/searchStream") && s.calls.some((c) => c.method === "session/search") && value.items[0].sessionId === "old-gateway",
    JSON.stringify(s.calls.map((c) => c.method)),
  );
}

// 10. onEnd 防御:没收到 done 就结束时返回已收集结果
{
  const s = fakeStreamClient((opts) => {
    opts.onItem({ type: "matches", items: [{ sessionId: "x", snippet: "partial" }] });
    opts.onEnd();
  });
  const value = await s.client.searchSessions("hello");
  check("流意外结束时保留已收结果", value.items.length === 1 && value.hasMore === false, JSON.stringify(value));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (failed.length) console.log("失败:", failed.map((f) => f.name).join("; "));
process.exit(failed.length ? 1 : 0);
