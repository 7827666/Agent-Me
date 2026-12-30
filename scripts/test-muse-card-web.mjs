// Offline Chromium fixture. The probe runs unmodified against a real DOM;
// its location argument is synthetic. Never navigate to a Muse page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runCardFixture } from "./muse-card-browser.mjs";

const probe = readFileSync(new URL("../src-tauri/src/session_manager/muse_card_web.js", import.meta.url), "utf8");
const send = readFileSync(new URL("../src-tauri/src/session_manager/muse_card_web_send.js", import.meta.url), "utf8");
assert.doesNotMatch(probe + send, /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|postMessage|sendBeacon|innerHTML|href|cookieStore|KeyboardEvent|setTimeout|setInterval)\b/);
assert.doesNotMatch(probe, /document\.(?:body|cookie)|\.(?:click|focus|scrollIntoView|dispatchEvent|setAttribute|appendChild|remove)\s*\(/);

function check(read, submit, preview) {
  let checks = 0;
  const equal = (got, want, label) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw Error(label + " got " + JSON.stringify(got).slice(0, 200));
    }
    checks++;
  };
  const empty = { messages: [], truncated: false };
  const user = content => ({ role: "user", content });
  const bot = content => ({ role: "assistant", content });
  const unknown = content => ({ role: "unknown", content });
  const bubble = (content, role = "assistant") => '<div data-message-author-role="' + role + '">' + content + "</div>";
  const main = html => "<main>" + html + "</main>";
  const list = html => '<section data-testid="message-list">' + html + "</section>";
  const run = (html, url = "https://muse.ai/chat") => {
    const root = document.getElementById("fixture");
    root.innerHTML = html;
    const mutations = new MutationObserver(() => {});
    mutations.observe(root, { attributes: true, subtree: true, childList: true, characterData: true });
    const result = JSON.parse(read(new URL(url)));
    equal(mutations.takeRecords().length, 0, "must never mutate page");
    mutations.disconnect();
    equal(result.canSend, false, "no composer");
    return { messages: result.messages, truncated: result.truncated };
  };
  const transcript = main(list(bubble("问", "user") + bubble("答")));
  for (const url of ["https://muse.ai/", "https://www.muse.ai/c/a-B.1", "https://muse.ai/chat/123/",
    "https://app.muse.ai/hatch/abc", "https://muse.ai/chat"]) {
    equal(run(transcript, url), { messages: [user("问"), bot("答")], truncated: false }, url);
  }
  for (const url of ["http://muse.ai/", "https://muse.ai:8443/", "https://muse.ai.example.invalid/chat",
    "https://notmuse.ai/chat", "https://muse.ai/login", "https://muse.ai/chat/settings",
    "https://muse.ai/settings/usage", "https://muse.ai/network", "https://muse.ai/share/abc"]) {
    equal(run(transcript, url), empty, url);
  }
  const nested = '<div data-testid="conversation-turn-1"><div data-message-id="x" data-role="user">' +
    '<span data-testid="message-bubble"><span data-testid="message-text">重复</span></span></div>' +
    '<div data-hatch-message="assistant"><div class="markdown"><p>甲<b>乙</b></p><p>丙<br>丁</p></div></div></div>';
  equal(run(main(nested + bubble("重复", "user"))), {
    messages: [user("重复"), bot("甲乙\n丙\n丁"), user("重复")], truncated: false,
  }, "nested bubbles, repeated rows and order");
  equal(run(main('<div role="log"><article class="human"><div class="message-content">Hi</div></article>' +
    '<article class="prose">?</article><div data-testid="assistant-message">好</div></div>')).messages,
    [user("Hi"), unknown("?"), bot("好")], "list fallback and unknown roles");
  equal(run(main('<article>outside</article><div class="prose">generic</div>') + "page text"), empty, "no catch-all");
  equal(run(main(bubble('<span class="message-bubble user-label">A</span>') +
    '<div data-testid="assistant-response">B</div><div data-message-id="c" class="self-start">C</div>')).messages,
    [bot("A"), bot("B"), unknown("C")], "explicit author takes precedence over styling");
  equal(run(main(bubble("tool output", "tool") + bubble("system text", "system") +
    '<div data-message-id="hidden" style="height:0;overflow:hidden">not displayed</div>')), empty, "non-chat and collapsed rows");
  const excluded = ["aside", "nav", "form", "header", "footer", "button", "dialog", "a"].map(tag =>
    "<" + tag + ">" + bubble("never") + "</" + tag + ">").join("") +
    ["hidden", "inert", 'aria-hidden="true"', 'style="display:none"', 'style="opacity:0"',
      'style="visibility:hidden"', "data-private", "data-sensitive", 'class="draft"', 'role="textbox"',
      'data-testid="settings-panel"', "contenteditable", 'class="composer"', 'class="sidebar"',
      'role="status"', 'role="alert"', 'class="sr-only"'].map(attr =>
      "<div " + attr + ">" + bubble("never") + "</div>").join("");
  equal(run(main(list(excluded))), empty, "hidden, controls and sidebars");
  const inner = '可见<a href="#fragment">link</a><textarea>draft</textarea><button>action</button>' +
    '<div hidden>hidden</div><span data-sensitive>secret</span><span role="link">url</span>';
  equal(run(main(list(bubble(inner) + bubble("password=fixture-secret") + bubble("https://example.invalid/key") +
    bubble("验证码 1234") + bubble("person@example.invalid") + bubble("ok")))).messages,
    [bot("可见"), bot("ok")], "links, hidden descendants, drafts and secrets");
  const many = n => main(Array.from({length:n}, (_, i) => bubble(String(i))).join(""));
  equal(run(many(80)).truncated, false, "exact row limit");
  const recent = run(many(82));
  equal([recent.messages.length, recent.messages[0].content, recent.messages.at(-1).content, recent.truncated],
    [80, "2", "81", true], "retain latest rows");
  const full = "甲".repeat(16000);
  equal(run(main(bubble(full))).truncated, false, "exact text limit");
  const clipped = run(main(bubble(full.slice(1) + "🙂")));
  equal([clipped.truncated, clipped.messages[0].content === full.slice(1)], [true, true], "avoid split surrogate");
  const big = run(main(bubble(full).repeat(12)));
  equal([big.truncated, big.messages.reduce((sum, m) => sum + m.content.length, 0), big.messages.at(-1).content.length],
    [true, 180000, 16000], "total limit favors newest messages");

  function chat({ url = "https://muse.ai/chat/1", extra = "", before = "", after = "", label = "发送消息",
    hint = "Message Muse", editor = "textarea", initial = "", disabled = false, duringInput = null } = {}) {
    const f = document.getElementById("fixture");
    f.innerHTML = main(list(bubble("问题", "user") + bubble("请选择") + extra) + before + '<form>' +
      '<' + editor + (editor === "div" ? ' contenteditable="true"' : "") +
      ' aria-label="' + hint + '">' + initial + '</' + editor + '>' +
      '<button type="button" aria-label="' + label + '"' + (disabled ? " disabled" : "") + '> </button>' +
      after + "</form>");
    const location = new URL(url);
    const readHere = () => read(location);
    const current = () => JSON.parse(readHere());
    const box = f.querySelector("form").firstElementChild;
    const button = box.nextElementSibling;
    const events = [];
    const value = () => editor === "textarea" ? box.value : box.textContent;
    box.addEventListener("input", e => {
      events.push([e.inputType, e.data, value()]);
      duringInput?.({ f, box, button, location });
    });
    button.addEventListener("click", () => events.push("click"));
    const result = (revision, text = "收到") => JSON.parse(submit(readHere, revision, text));
    const attempt = (revision, text) => result(revision, text).sent;
    return { current, events, value, box, button, attempt, result, location, f };
  }
  const options = "请选择？\nA. 继续\nB. 返回";
  const introduction = "先比较两种构图的留白和光线。".repeat(220);
  const longAnswer = "B. " + "先拍自然光版本，保留左侧的留白。".repeat(6);
  const longHtml = "<p>" + introduction + "</p><p>先拍哪组？</p><p>A. 先拍正面照</p><p>" + longAnswer + "</p>";
  const longChat = chat({url:"https://muse.ai/chat/photo",extra:bubble(longHtml)});
  const longState = longChat.current();
  equal([longState.allowChoices,longState.messages.at(-1).content],
    [true,introduction+"\n先拍哪组？\nA. 先拍正面照\n"+longAnswer],"multiline prompt and complete long label");
  equal(longChat.attempt(longState.revision,longAnswer),true,"submit long option in verified mock composer");
  equal(longChat.events,[["insertText",longAnswer,longAnswer],"click"],"exact long option, once");
  const shortBox = chat({url:"https://muse.ai/chat/narrow",extra:bubble(longHtml)});
  shortBox.box.maxLength=40;
  equal([shortBox.attempt(shortBox.current().revision,longAnswer),shortBox.events,shortBox.value()],
    [false,[],""],"never truncate a choice to fit a smaller editor");
  const clippedQuestion = chat({extra:bubble(full+"更多内容\n"+options)}).current();
  equal([clippedQuestion.truncated,clippedQuestion.allowChoices],[true,false],"no actions on a clipped web question");
  // A clipped trailing newline can be trimmed by the web reader. Only
  // allowChoices, not the history-wide truncation flag, asserts completeness.
  equal(chat({extra:bubble(full+"\n"+options)}).current().allowChoices,false,"line break at the exact read boundary");
  const partial = chat({ extra: bubble("密码重置后将删除所有文件\n" + options) }).current();
  equal(partial.messages.at(-1).content, options, "warning was filtered");
  const pendingFile = chat({ before: '<div class="attachment-preview">queued document</div>' });
  const blocked = pendingFile.attempt(pendingFile.current().revision);
  const disabled = chat({ url: "https://muse.ai/chat/off", disabled: true });
  const failed = disabled.result(disabled.current().revision);
  equal([partial.allowChoices, blocked, failed.sent, disabled.value()], [false, false, false, ""],
    "filtered warning, adjacent attachment and disabled send");
  for (const content of [
    '密码重置后将删除所有文件\n', '<a href="#warning">重要风险</a>', '<code>rm</code>',
    '<pre>样例</pre>', '<span data-private>私密前缀</span>', '<span hidden>条件</span>',
    '<div class="attachment-preview">file</div>', '<img alt="说明">', 'https://example.invalid/risk ',
    'A. ' + "文".repeat(16001), String.fromCharCode(96) + "示例" + String.fromCharCode(96),
  ]) {
    const state = chat({ extra: bubble(content + options) }).current();
    equal([state.canSend, state.allowChoices], [true, false], "partial or non-plain assistant message");
  }
  const ambiguous = chat({ extra: '<div data-message-id="m" class="assistant">' + options + '</div>' });
  equal(ambiguous.current().allowChoices, false, "role inferred from CSS alone");
  const clean = chat({ extra: bubble(options) });
  const cleanState = clean.current();
  equal(cleanState.allowChoices, true, "complete assistant message");
  clean.f.querySelector("section").lastElementChild.insertAdjacentHTML("afterbegin", '<a>风险</a>');
  equal(clean.attempt(cleanState.revision), false, "lossy rendering invalidates previous choices");
  equal(clean.events, [], "no input for stale choices");
  for (const marker of ['data-status="streaming"', 'data-state="generating"', 'data-status="waiting_approval"']) {
    const pending = chat({ extra: '<div ' + marker + '>' + bubble(options) + '</div>' }).current();
    equal([pending.messages.at(-1).content, pending.canSend, pending.allowChoices],
      [options, false, false], "unfinished reply remains readable without actions " + marker);
  }
  const unrelated = '<section role="log"><article data-role="assistant">你选哪个？<br>A. 周报<br>B. 新闻</article></section>';
  const mixed = chat();
  const prior = mixed.current();
  mixed.f.insertAdjacentHTML("beforeend", unrelated);
  const mixedState = mixed.current();
  equal(mixedState.messages, prior.messages, "unrelated log is never appended to the chat");
  equal([mixedState.canSend, mixedState.allowChoices, mixed.attempt(prior.revision, "A. 周报"), mixed.events],
    [false, false, false, []], "ambiguous log cannot target original composer");
  equal(run(unrelated), empty, "a standalone activity log is not a chat");
  equal(run(list(bubble("仅供查看"))).messages, [bot("仅供查看")], "standalone dedicated feed is read-only");
  equal(chat({ before: unrelated }).current().canSend, false, "sibling logs are ambiguous");
  equal(chat({ before: list(bubble("another thread")) }).current().canSend, false, "second chat list");
  const multiple = chat();
  multiple.f.insertAdjacentHTML("beforeend", main(list(bubble("另一窗口"))));
  equal([multiple.current().messages, multiple.current().canSend], [[], false], "multiple visible main panes");
  const detached = chat();
  detached.f.append(detached.f.querySelector("form"));
  equal(detached.current().canSend, false, "editor outside active main");
  const inline = chat();
  inline.f.querySelector("section").append(inline.f.querySelector("form"));
  equal(inline.current().canSend, false, "editor inside transcript");
  const unmarked = chat({ before: unrelated });
  unmarked.f.querySelector("section").removeAttribute("data-testid");
  equal(unmarked.current().canSend, false, "a generic log cannot take over an unmarked transcript");
  equal(chat({ before: "<div hidden>" + unrelated + "</div>" }).current().canSend, true, "hidden logs do not interfere");
  let page = chat({ disabled: true, duringInput: ({ button }) => { button.disabled = false; } });
  const ready = page.current();
  equal(ready.canSend, true, "empty editor with exact disabled button");
  equal(ready.revision.includes("muse.ai"), false, "no URL in revision");
  equal(ready.revision, page.current().revision, "stable revision");
  for (const invalid of ["", "  ", "a\nb", "a".repeat(2001), null]) {
    equal(page.attempt(ready.revision, invalid), false, "invalid text");
  }
  equal(page.events, [], "invalid input leaves editor untouched");
  equal(page.attempt(ready.revision), true, "send after synchronous activation");
  equal(page.events, [["insertText", "收到", "收到"], "click"], "one input and one click");
  page.box.value = "";
  equal(page.attempt(ready.revision), false, "same revision cannot resend even when page clears input");

  for (const config of [
    { initial: "draft" }, { initial: " " }, { editor: "div", initial: "<b>draft</b>" },
    { before: "<textarea></textarea>" }, { after: '<button aria-label="Send"></button>' },
    { before: '<button>确认</button>' }, { after: '<button aria-label="Stop generating"></button>' },
    { before: '<span role="button">Allow once</span>' }, { before: '<div class="permission-prompt">请批准</div>' },
    { before: '<button aria-label="Send message"></button>' }, { before: '<input autocomplete="one-time-code">' },
    { after: '<div class="attachment">已上传</div>' }, { extra: bubble("等待回复", "user") },
    { before: '<div data-testid="upload-progress">进度</div>' }, { before: '<span class="file-chip">文档</span>' },
    { extra: bubble('<a href="#ref">link only</a>') }, { extra: bubble("验证码 9999") },
    { after: '<div data-testid="attachment-preview">file</div>' }, { before: '<div aria-busy="true">工作中</div>' },
    { before: '<dialog open>审批</dialog>' }, { before: '<div data-testid="approval">Approve</div>' },
    { url: "https://muse.ai/settings" }, { url: "https://muse.ai.invalid/chat" },
    { hint: "Search messages" }, { label: "Send approval" }, { label: "Submit" }, { label: "语音" },
  ]) {
    page = chat({ url: "https://muse.ai/chat/2", ...config });
    const state = page.current(), old = page.value();
    equal(state.canSend, false, "not sendable " + JSON.stringify(config));
    equal(page.attempt(state.revision), false, "refuse before input");
    equal([page.events.length, page.value()], [0, old], "no edits to draft or unsafe form");
  }
  page = chat({ url: "https://muse.ai/chat/3", editor: "div", label: "Send message" });
  const editable = page.current();
  equal(page.attempt(editable.revision, "<b>原样</b>"), true, "plain-text contenteditable");
  equal(page.box.children.length, 0, "literal text only");
  page = chat({ url: "https://muse.ai/chat/4" });
  const old = page.current();
  page.location.pathname = "/chat/5";
  equal(page.attempt(old.revision), false, "stale URL");
  const changedPage = page.current();
  page.f.querySelector('[data-message-author-role="assistant"]').textContent = "新消息";
  equal(page.attempt(changedPage.revision), false, "stale messages");
  const changedText = page.current();
  page.f.querySelector('[data-message-author-role="assistant"]').setAttribute("data-message-id", "new-id");
  equal(page.attempt(changedText.revision), false, "same text in a new turn");
  page.button.setAttribute("title", "Delete");
  equal(page.current().canSend, false, "conflicting button labels");
  page.button.removeAttribute("title");
  page.button.setAttribute("formaction", "about:blank");
  equal(page.current().canSend, false, "form action cannot redirect");
  equal(page.events, [], "stale form remains untouched");
  for (const duringInput of [
    ({ location }) => { location.pathname = "/chat/new"; },
    ({ button }) => { button.setAttribute("aria-label", "Approve"); },
    ({ button }) => { button.replaceWith(button.cloneNode(true)); },
    ({ box }) => { box.value = "changed"; },
    ({ f }) => { f.querySelector("main").setAttribute("aria-busy", "true"); },
    ({ f }) => { f.insertAdjacentHTML("beforeend", unrelated); },
    ({ f }) => { f.insertAdjacentHTML("beforeend", '<div class="attachment-preview">queued file</div>'); },
  ]) {
    page = chat({ url: "https://muse.ai/chat/6", duringInput });
    equal(page.result(page.current().revision), { sent: false, draft: true }, "unsafe cleanup reports possible draft");
    equal(page.events, [["insertText", "收到", "收到"]], "never click after context changes");
  }
  for (const editor of ["textarea", "div"]) {
    page = chat({ editor, disabled: true, initial: editor === "div" ? "<br>" : "" });
    equal(page.result(page.current().revision), { sent: false }, "safe rollback");
    equal(page.value(), "", "empty editor restored");
    equal(page.events, [["insertText", "收到", "收到"], ["deleteContentBackward", null, ""]], "framework notified");
    if (editor === "div") equal(page.box.firstChild.nodeName, "BR", "contenteditable placeholder restored");
  }
  page = chat({ duringInput: ({ box }) => { box.value = "user edit"; } });
  equal(page.result(page.current().revision), { sent: false, draft: true }, "edited input reported");
  equal(page.value(), "user edit", "never overwrite changed input");
  page = chat();
  const originalDispatch = page.box.dispatchEvent.bind(page.box);
  page.box.dispatchEvent = e => {
    if (e.inputType === "insertText") throw Error("input exception");
    return originalDispatch(e);
  };
  equal(page.result(page.current().revision), { sent: false }, "input exception rolls back when safe");
  equal(page.value(), "", "exception leaves no draft");
  page = chat({ url: "https://muse.ai/chat/throw" });
  const pending = page.current().revision;
  page.button.click = () => { throw Error("click exception"); };
  equal(page.result(pending), { sent: false, draft: true }, "uncertain submission warns of draft");
  page.box.value = "";
  equal(page.attempt(pending), false, "never retry after click exception");

  // The desktop summary can read a completed reply even when the card cannot send.
  // It must never inspect a draft or return an earlier turn as the latest one.
  const fixture = document.getElementById("fixture");
  const summary = (html, url = "https://muse.ai/chat/1") => {
    fixture.innerHTML = html;
    const mutations = new MutationObserver(() => {});
    mutations.observe(fixture, { attributes: true, subtree: true, childList: true, characterData: true });
    const result = JSON.parse(preview(new URL(url)));
    equal(mutations.takeRecords().length, 0, "widget never changes the page");
    mutations.disconnect();
    return result;
  };
  const thread = (html, controls = "") => main(list(bubble("旧消息") + bubble("问", "user") + html) + controls);
  equal(summary(transcript), bot("答"), "read-only reply without a composer");
  equal(summary(list(bubble("仅供查看"))), bot("仅供查看"), "dedicated feed without a main");
  equal(summary(main(nested)), bot("甲乙\n丙\n丁"), "last bubble in a multi-author turn");
  equal(summary(thread(bubble("答<button>复制</button><time>12:20</time>"))), bot("答"), "skip controls");
  for (const row of [
    '<div data-sender="assistant">答</div>',
    '<div data-message-id="a" data-sender="assistant">答</div>',
    '<div data-message-id="a"><span data-sender="assistant">答</span></div>',
    '<div data-role="model" data-status="done">答</div>',
    '<div data-state="completed" data-sender="muse">答</div>',
    '<div data-sender="assistant"><span data-testid="message-bubble">答</span></div>',
  ]) equal(summary(thread(row)), bot("答"), "explicit widget speaker " + row);
  equal(summary('<div data-sender="assistant">答</div>'), null, "a speaker alone does not identify a transcript");
  equal(run(thread('<div data-sender="assistant">答</div>')).messages.at(-1), user("问"),
    "widget-specific boundaries never change the card transcript");
  for (const tail of [
    '<div data-sender="user">提问</div>', '<div data-sender="self">提问</div>',
    '<div data-sender="unknown">未知来源</div>', '<div data-state="streaming">生成中</div>',
  ]) equal(summary(thread(bubble("旧答") + tail)), null, "do not fall back to a stale reply " + tail);
  for (const status of ["streaming", "generating", "waiting_approval", "waiting-approval"]) {
    for (const attr of ["data-status", "data-state"]) {
      const busy = '<div ' + attr + '="' + status + '">';
      equal(summary(thread(busy + bubble("答") + "</div>")), null, "unfinished container " + busy);
      equal(summary(thread(bubble(busy + "答</div>"))), null, "unfinished fragment " + busy);
    }
  }
  const choices = '<div class="choices"><button type="button">确认</button><button type="button">换一个</button></div>';
  equal(summary(thread(bubble("哪个标题更合适？" + choices))), bot("哪个标题更合适？"), "inline answer choices");
  equal(summary(thread(bubble("答"), choices)), null, "a confirm button outside the reply still blocks");
  equal(summary(thread(bubble("请求授权访问目录" + choices))), null, "an authorization prompt is not an answer choice");
  equal(summary(thread(bubble("确认删除文件？" + choices))), null, "destructive confirmation");
  equal(summary(thread(bubble("答" + choices.replace("确认", "确认授权")))), null, "permission action in choices");
  equal(summary(thread(bubble("答" + choices.replace("button\"", "submit\"")))), null, "submit action in choices");
  equal(summary(thread(bubble("答" + choices.replace("换一个", "取消")))), null, "confirm and cancel pair");
  equal(summary(thread(bubble("答<button>确认</button>"))), null, "ambiguous confirmation");
  equal(chat({ extra: bubble("哪个标题更合适？" + choices) }).current().canSend, false, "card send remains locked");
  equal(summary(thread(bubble('<p>参考<a href="https://example.invalid/">这本书</a></p>' +
    '<pre><code>not shared</code></pre><p>明天再看</p>'))), bot("参考这本书\n[代码]\n明天再看"),
    "keep the surrounding paragraphs, never the link address or code");
  equal(summary(thread(bubble('普通<a href="#ref">https://example.invalid/</a><a>无地址</a>' +
    '<span hidden>不要显示</span><script type="text/plain">private<\/script>'))), bot("普通无地址"), "visible anchor text only");
  equal(summary(thread(bubble("请读 [资料](https://example.invalid/read) 再答"))), bot("请读 资料 再答"), "Markdown link");
  equal(summary(thread(bubble("请读 <a>https://<span>example.invalid/read</span></a> 再答"))),
    bot("请读  再答"), "a formatted address is still an address");
  equal(summary(thread(bubble("开头\n~~~js\nredacted()\n~~~\n结尾"))),
    bot("开头\n[代码]\n结尾"), "literal Markdown code block");
  equal(summary(thread(bubble("🙂".repeat(550)))), bot("🙂".repeat(512)), "bound the widget payload by code point");
  equal(summary(main(list(bubble("旧回复") + '<div data-role="assistant" data-private>不显示</div>'))), null,
    "do not fall back when the last turn is private");
  for (const text of ["密码：\nDemo-Only!", "<p>API key:</p><p>fixture-value</p>",
    "前文<br>验证码<br>1234", "示例\npassword=fixture-value\n后文"]) {
    equal(summary(thread(bubble(text))), null, "a sensitive line suppresses the whole widget reply");
  }
  for (const editor of ["textarea", "div"]) {
    const draft = chat({ initial: "private draft", editor });
    let reads = 0;
    for (const key of ["value", "childNodes", "innerText", "textContent"]) {
      Object.defineProperty(draft.box, key, { get() { reads++; throw Error("draft accessed"); } });
    }
    equal([JSON.parse(preview(draft.location)), reads, draft.events], [bot("请选择"), 0, []], "ignore draft " + editor);
  }
  for (const config of [
    [bubble("等待", "user")], [bubble("未知", "other")], ['<div class="assistant message-bubble">猜测</div>'],
    [bubble('<span data-private>私密内容</span>')], [bubble("https://example.invalid/")],
    [bubble('<div data-streaming="true">未完成</div>')], [bubble("中间态"), '<button aria-label="Stop generating"></button>'],
    [bubble("中间态"), '<div data-testid="approval">审批</div>'], [bubble("中间态"), '<button>允许</button>'],
    [bubble("中间态"), '<div aria-busy="true">生成中</div>'], [bubble("中间态"), '<dialog open>确认</dialog>'],
    [bubble("中间态"), list(bubble("另一窗口"))], [bubble("中间态"), unrelated],
    ['<div data-role="user">' + bubble("歧义") + "</div>"],
    ['<div data-role="user" data-message-author-role="assistant">歧义</div>'],
    ['<div data-sender="assistant">答<span data-sender="user">提问</span></div>'],
    [bubble('答<a data-sender="user">提问</a>')],
    [bubble('答<a><span data-role="human">提问</span></a>')],
    ['<div data-sender="user"><div data-sender="assistant">答</div></div>'],
  ]) equal(summary(thread(...config)), null, "unavailable widget tail " + JSON.stringify(config));
  equal(summary(transcript + main(list(bubble("另一窗口")))), null, "widget rejects multiple main panes");
  equal(summary(transcript, "https://muse.ai/settings"), null, "never read a settings page");
  equal(summary(transcript, "https://muse.ai.invalid/chat"), null, "never read an untrusted origin");
  for (const [name, value] of [["__maamWebReplyTracker", { pending: true }], ["__maamGroupJobs", { busy: true }]]) {
    window[name] = value;
    equal(summary(transcript), null, "pending chat " + name);
    delete window[name];
  }
  return checks;
}

const html = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
  'content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">' +
  '<div id="fixture"></div><output></output><script>try {' +
  'const read = function(location){return (\n' + probe + '\n(false))};' +
  'const widget = function(location){return (\n' + probe + '\n(true))};' +
  'const n = (' + check.toString() + ')(read,' + send + ',widget);' +
  'document.querySelector("output").textContent="passed "+n;' +
  '} catch(e) {document.querySelector("output").textContent="failed "+e.message;}</script>';
await runCardFixture("Muse card web transcript", html);
