// Run the manager itself with no real accounts, WebViews or microphone.
import { build } from "vite";
import { runCardFixture } from "./muse-card-browser.mjs";

function setup(platform, language, listWidth, railVisible) {
  window.addEventListener("error", e => { window.bootError = e.message; });
  window.addEventListener("unhandledrejection", e => { window.bootError = e.reason?.message; });
  localStorage.setItem("maam_language", language);
  localStorage.setItem("maam_desktop_sidebar_layout_v2", JSON.stringify({ listWidth, railVisible }));
  const state = {
    platform, providers: [{ id: "muse", name: "Muse", shortName: "Muse", enabled: true }], selectedProviderId: "muse",
    accounts: [], activeAccount: null, warmAccounts: [], pendingCleanup: [], conflicts: [],
    groupChats: [], externalAgents: [], cueDirectChats: [], proxyPools: [],
    settings: { language, updateCheckEnabled: false },
  };
  const calls = [];
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    async invoke(command, args) {
      calls.push(command);
      if (command === "get_manager_state") return structuredClone(state);
      if (command === "set_modal_active") return { ...state, modalActive: args.active };
      return null;
    },
  };
  return calls;
}

async function test(calls, platform, language, listWidth, railVisible) {
  let checks = 0;
  const check = (ok, message) => {
    if (!ok) throw new Error(message);
    checks++;
  };
  const opened = () => calls.filter(c => c === "show_muse_card").length;
  const wait = async fn => {
    for (let n = 0; n < 60 && !fn(); n++) await new Promise(resolve => setTimeout(resolve, 10));
    check(fn(), window.bootError || "timeout waiting for " + fn);
  };
  const find = selector => document.querySelector(selector);
  const input = () => find("#cmd-palette-input");
  await wait(() => find("#desktop-search-input"));
  check(!window.bootError, window.bootError);
  const button = find(".wx-quick-action-bar [data-open-muse-card]");
  const rail = find("#muse-card-btn");
  check(!opened(), "opening the client should not open a card");
  if (platform === "linux") {
    check(!button && !rail, "unsupported platform");
  } else {
    check(button?.innerText.trim() === (language === "en" ? "Muse card" : "桌面卡片"), "visible label");
    for (const action of document.querySelectorAll(".wx-quick-action-btn")) {
      check(action.offsetWidth > 0 && action.scrollWidth <= action.clientWidth, "no clipped labels");
    }
    const row = find("#sync-all-btn").offsetTop;
    check(listWidth === 180 ? button.offsetTop > row : button.offsetTop === row, "responsive action bar");
    button.click();
    check(opened() === 1, "chat list opens once");
    if (railVisible) {
      rail.click();
      check(opened() === 2, "rail uses the same command");
    }
  }
  window.dispatchEvent(new KeyboardEvent("keydown", {
    key: "k", metaKey: platform === "macos", ctrlKey: platform !== "macos", cancelable: true,
  }));
  await wait(input);
  input().value = language === "en" ? "muse desktop card" : "卡片";
  input().dispatchEvent(new Event("input", { bubbles: true }));
  if (platform === "linux") {
    check(!find(".cmd-palette-item"), "no unsupported command");
  } else {
    const count = opened();
    check(document.querySelectorAll(".cmd-palette-item").length === 1, "find the command");
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await wait(() => opened() === count + 1);
    check(!input(), "dismiss command palette");
  }
  check(!calls.some(c => ["switch_account", "dictate_muse_card", "send_muse_card_reply"].includes(c)),
    "opening the card must not switch the client or send anything");
  return checks;
}

const [bundle] = await build({
  configFile: false, logLevel: "error",
  build: {
    write: false, lib: { entry: "src/main.ts", formats: ["iife"], name: "Manager" },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const source = bundle.output.find(o => o.type === "chunk" && o.isEntry).code;
const css = bundle.output.find(o => o.fileName.endsWith(".css")).source;
for (const fixture of [["macos", "zh-CN", 264, true], ["windows", "en", 180, false], ["linux", "zh-CN", 264, true]]) {
  const args = JSON.stringify(fixture);
  const html = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
    <style>${css}</style><div id="app"></div><output></output>
    <script>const calls = (${setup})(...${args});</script>
    <script>${source.replace(/<\/script/gi, "<\\/script")}</script>
    <script>(${test})(calls, ...${args}).then(
      n => document.querySelector("output").textContent = "passed " + n,
      e => document.querySelector("output").textContent = "failed " + e.message
    )</script>`;
  await runCardFixture("Muse card launcher " + fixture[0], html);
}
