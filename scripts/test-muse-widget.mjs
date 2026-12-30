import assert from "node:assert/strict";
import { mock } from "node:test";
import { build } from "vite";

globalThis.document = { documentElement: {} };
globalThis.localStorage = { getItem: () => "zh-CN" };
const [bundle] = await build({
  configFile: false, logLevel: "error",
  build: {
    write: false, lib: { entry: "src/museCard/widget.ts", formats: ["es"] },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const moduleUrl = "data:text/javascript;base64," + Buffer.from(bundle.output[0].code).toString("base64");
const { widgetPublisher } = await import(moduleUrl);

const now = Date.now();
const key = uuid => ({ providerId: "muse", uuid });
const account = (uuid, extra = {}) => ({
  ...key(uuid), createdAtMs: now - 1000, agentName: uuid, alias: "PRIVATE", authState: "authenticated",
  avatarUrl: "data:image/webp;base64,YWJj", proxyUrl: "https://token:PRIVATE@example.invalid",
  quotaDetail: { planUsedPercent: 12, planValue: "已使用 12%", planSubtext: "约 2 小时后重置",
    observedAtMs: now, planResetAtMs: now + 37 * 3600000 },
  ...extra,
});
const accounts = [
  account("out", { authState: "logged_out" }), account("unknown", { authState: "unknown" }),
  account("expired", { cookieExpiresAtMs: now - 1 }), account("other", { providerId: "hark" }),
  account("conflict"), account("clean"), account("missing-created", { createdAtMs: undefined }),
  account("a", { agentName: "token=PRIVATE", avatarUrl: "https://example.invalid/PRIVATE" }),
  account("b", { quotaDetail: { planValue: "", planSubtext: "token=PRIVATE", planResetAtMs: now + 1000 } }),
  account("c", { proxyPoolId: "pool", proxyPoolNodeId: "ambiguous",
    quotaDetail: { planValue: "用尽", planUsedPercent: 100, extraLabel: "额外", extraUsedPercent: 30,
      planSubtext: "约 2 天后重置", extraSubtext: "永不过期" } }),
  account("d"), account("e", { createdAtMs: now - 5000, proxyPoolId: "pool", proxyPoolNodeId: "east" }),
];
const manager = {
  platform: "macos", providers: [{ id: "muse", enabled: true }], accounts,
  activeAccount: key("e"), lastCommitted: key("c"), pendingCleanup: [key("clean")],
  conflicts: [{ uuid: "conflict", providers: ["muse", "hark"] }],
  proxyPools: [{ id: "pool", subscriptionNodes: [
    { id: "east", enabled: true, name: "Tokyo · PRIVATE" },
    { id: "ambiguous", enabled: true, name: "Singapore · JP" },
  ] }],
  cueDirectChats: [{ messages: [{ content: "PRIVATE" }] }], settings: { password: "PRIVATE" },
};
const original = structuredClone(manager);
const calls = [], writes = [], opens = [], expands = [];
let state = null, enabled = false, nextStatus, nextWrite;
const publisher = widgetPublisher(() => state, async (command, args) => {
  calls.push([command, args]);
  if (command === "muse_widget_status") {
    const result = nextStatus ?? { enabled };
    nextStatus = undefined;
    return result;
  }
  writes.push(args.snapshot);
  const result = nextWrite;
  nextWrite = undefined;
  return result;
}, async uuid => { opens.push(uuid); }, async uuid => { expands.push(uuid); });
const checks = () => calls.filter(([cmd]) => cmd === "muse_widget_status").length;
const ids = () => writes.at(-1).sessions.map(s => s.uuid);
const tick = async (ms = 0) => {
  mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
};
async function link(action, uuid) {
  nextStatus = { enabled, action, uuid };
  publisher.wake();
  await tick();
}

mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now });
try {
  for (state of [null, { ...manager, platform: "windows" }, { ...manager, platform: "linux" }]) {
    publisher.start();
    publisher.refresh();
    publisher.wake();
    await tick(50000);
  }
  assert.equal(calls.length, 0);
  state = manager;
  publisher.start();
  publisher.start();
  await tick();
  for (let i = 0; i < 100; i++) publisher.refresh();
  await tick(1000);
  assert.deepEqual(calls, [["muse_widget_status", undefined]]);

  enabled = true;
  await tick(24000);
  assert.deepEqual(ids(), ["e", "a", "b", "c"]);
  assert.deepEqual(Object.keys(writes[0]).sort(), ["language", "sessions"]);
  assert.equal(writes[0].language, "zh-CN");
  const [e, a, b, c] = writes[0].sessions;
  assert.deepEqual(e, { uuid: "e", createdAtMs: now - 5000, name: "e", avatar: "data:image/webp;base64,YWJj",
    percent: 88, value: "88%", extra: false, observedAt: now, resetAt: now + 37 * 3600000,
    reset: "1D12H", region: "JP" });
  assert.equal(a.avatar, null);
  assert.equal(b.reset, "—");
  assert.equal(c.region, null);
  assert.deepEqual([c.extra, c.value, c.reset], [true, "70%", "≈2D"]);
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE|example\.invalid|Tokyo|proxy|token|messages/);
  for (let i = 0; i < 100; i++) publisher.refresh();
  await tick(1000);
  assert.equal(writes.length, 1);
  assert.equal(checks(), 2);
  await tick(24000);
  assert.equal(writes.length, 2, "periodic refresh even if only native messages changed");

  state = { ...manager, activeAccount: key("out") };
  publisher.refresh();
  await tick(500);
  assert.deepEqual(ids(), ["c", "a", "b", "d"]);
  state = { ...manager, activeAccount: null, lastCommitted: null };
  publisher.refresh();
  await tick(500);
  assert.deepEqual(ids(), ["a", "b", "c", "d"]);
  state = manager;
  publisher.refresh();
  await tick(500);
  // Click the visible tile during the manager's next coalescing window.
  state = { ...manager, activeAccount: key("d") };
  publisher.refresh();
  await link("select", "b");
  assert.deepEqual(ids(), ["b", "a", "e", "c"]);
  await link("select", "c");
  assert.deepEqual(ids(), ["c", "a", "e", "b"]);
  state = { ...manager, activeAccount: key("a") };
  await link("open", "c");
  await link("expand", "e");
  for (const invalid of ["unknown", "expired", "out", "conflict", "clean", "other", "missing"]) {
    await link("open", invalid);
    await link("expand", invalid);
    await link("select", invalid);
  }
  assert.deepEqual(ids(), ["c", "a", "e", "b"]);
  assert.deepEqual(opens, ["c"]);
  assert.deepEqual(expands, ["e"]);
  assert.deepEqual(manager, original);

  // Streaming should not postpone the first deadline or race an older write.
  const count = writes.length, polled = checks();
  let finish;
  nextWrite = new Promise(resolve => { finish = resolve; });
  for (let i = 0; i < 5; i++) {
    state = { ...manager, accounts: accounts.map(a => a.uuid === "c" ? { ...a, agentName: "New" + i } : a) };
    publisher.refresh();
    await tick(100);
  }
  assert.equal(writes.length, count + 1);
  assert.equal(writes.at(-1).sessions[0].name, "New4");
  state = { ...manager, accounts: [] };
  publisher.refresh();
  await tick(500);
  await link("open", "c");
  assert.equal(checks(), polled);
  assert.equal(writes.length, count + 1);
  finish();
  await tick();
  assert.equal(writes.length, count + 2);
  assert.deepEqual(ids(), []);
  assert.deepEqual(opens, ["c"]);
  state = manager;
  publisher.refresh();
  await tick(500);
  assert.deepEqual(ids(), ["e", "a", "b", "c"]);
  state = { ...manager, providers: [{ id: "muse", enabled: false }] };
  publisher.refresh();
  await tick(500);
  assert.deepEqual(ids(), []);

  state = manager;
  enabled = false;
  await link("open", "e");
  publisher.refresh();
  await tick(1000);
  assert.deepEqual(opens, ["c"]);
  assert.deepEqual(ids(), []);
  enabled = true;
  nextStatus = new Promise(resolve => { finish = resolve; });
  publisher.wake();
  publisher.stop();
  publisher.start();
  finish({ enabled: true, action: "expand", uuid: "a" });
  await tick();
  assert.deepEqual(expands, ["e"]);
  assert.deepEqual(ids(), ["e", "a", "b", "c"]);

  // The status result cannot authorize a session removed while IPC was pending.
  nextStatus = new Promise(resolve => { finish = resolve; });
  publisher.wake();
  state = { ...manager, accounts: [] };
  finish({ enabled: true, action: "open", uuid: "e" });
  await tick();
  assert.deepEqual(opens, ["c"]);
  assert.deepEqual(ids(), []);

  // A failed status must not reuse old consent. A failed write can be retried.
  nextStatus = Promise.reject(new Error("status unavailable"));
  publisher.wake();
  await tick();
  state = manager;
  publisher.refresh();
  await tick(500);
  assert.deepEqual(ids(), []);
  nextWrite = new Promise((_, reject) => { finish = reject; });
  publisher.wake();
  await tick();
  finish(new Error("write failed"));
  await tick();
  const attempts = writes.length;
  publisher.refresh();
  await tick(500);
  assert.equal(writes.length, attempts + 1);
  assert.deepEqual(ids(), ["e", "a", "b", "c"]);

  // Republish on topic and last-message transitions without reading the body.
  const tail = { id: "PRIVATE_ID", role: "assistant", status: "streaming",
    get content() { throw new Error("widget must not access chat text"); } };
  const chat = { providerId: "muse", accountUuid: "e", activeTopicId: "PRIVATE_TOPIC", messages: [tail] };
  const other = { ...chat, accountUuid: "a" };
  const refresh = async (changed = true) => {
    const before = writes.length;
    publisher.refresh();
    await tick(500);
    assert.equal(writes.length, before + Number(changed));
  };
  state = { ...manager, cueDirectChats: [{ ...chat, providerId: "hark" }, other, chat] };
  await refresh();
  other.activeTopicId = "PRIVATE_other";
  await refresh(false);
  chat.activeTopicId = "PRIVATE_TOPIC_2";
  await refresh();
  tail.status = "done";
  await refresh();
  tail.role = "user";
  await refresh();
  tail.id = "PRIVATE_ID_2";
  await refresh();
  chat.messages = [];
  await refresh();
  state.cueDirectChats = [];
  await refresh();
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE|activeTopicId|messages|streaming/);

  // Older snapshots without observation timestamps must still expire.
  const legacy = account("legacy", { quotaDetail: { planValue: "", planSubtext: "约 1 分钟后重置" } });
  state = { ...manager, accounts: [legacy] };
  publisher.wake();
  await tick();
  const first = () => writes.at(-1).sessions[0];
  assert.deepEqual([first().reset, first().observedAt, first().resetAt], ["<1H", null, null]);
  for (let i = 0; i < 3; i++) {
    state = { ...state, accounts: [structuredClone(legacy)] };
    await tick(25000);
  }
  assert.equal(first().reset, "—");
  state = { ...manager, accounts: [{ ...legacy, createdAtMs: now }] };
  publisher.refresh();
  await tick(500);
  assert.deepEqual([first().createdAtMs, first().reset], [now, "<1H"]);
  state = { ...manager, accounts: [{ ...legacy, createdAtMs: now + 1 }] };
  publisher.refresh();
  await tick(500);
  assert.equal(first().createdAtMs, now + 1, "identity alone must invalidate the published data");

  const total = calls.length;
  state = { ...manager, platform: "windows" };
  publisher.refresh();
  await tick(500);
  await tick(50000);
  assert.equal(calls.length, total);
  assert.deepEqual([...new Set(calls.map(([cmd]) => cmd))], ["muse_widget_status", "publish_muse_widget"]);

  globalThis.localStorage.getItem = () => "en";
  const en = await import(moduleUrl + "#en");
  state = { ...manager, accounts: [account("day", { quotaDetail: { planValue: "", planSubtext: "today" } })] };
  const english = en.widgetPublisher(() => state, async (command, args) => {
    if (command === "muse_widget_status") return { enabled: true };
    writes.push(args.snapshot);
  });
  english.start();
  await tick();
  english.stop();
  assert.deepEqual([writes.at(-1).language, first().reset], ["en", "Today"]);
} finally {
  publisher.stop();
  mock.timers.reset();
}
console.log("Muse widget privacy, identity, countdowns, links, topics and ordered refresh passed");
