import { detailHints, quotaLevel, showFlag } from "./details";
import { resetCountdown } from "./reset";
import { portraitTheme } from "./theme";
import { conversation, type CardService } from "./conversation";
import { isCached, promote, reconcileSlots, type CardSession, type CardSnapshot } from "./model";

type CardAction = "open" | "drag" | "hide" | "pin" | "unpin" | "ready";
type Dispatch = (action: CardAction, uuid?: string) => Promise<void>;

const icon = (path: string, name = "") => `<svg class="${name}" aria-hidden="true" viewBox="0 0 24 24" fill="none"
 stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const arrow = icon('<path d="M6 18 18 6M6 6h12v12"/>');
const avatarHTML = '<span class="face" aria-hidden="true"></span>';
const pin = icon('<path d="M8 3h8m-7 0v6l-4 5v1h14v-1l-4-5V3m-3 12v6"/>');
const close = icon('<path d="m6 6 12 12M6 18 18 6"/>');
const clock = icon('<path d="M3 5v5h5"/><path d="M3.5 10A9 9 0 1 1 5 18M12 7v5l3 2"/>');
const node = icon('<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>', "globe");
const gauge = icon(`<circle class="rim" cx="12" cy="12" r="8.75"/>
  <circle class="remaining" cx="12" cy="12" r="8.75" pathLength="100" transform="rotate(-90 12 12)"/>
  <path class="zero-mark" d="M9 12h6"/>
  <path class="infinity" d="M12 12C8 4 2 6 2 12s6 8 10 0 10-6 10 0-6 8-10 0Z"/>`, "gauge");

function label(el: HTMLElement, text: string) {
  el.title = text;
  el.setAttribute("aria-label", text);
}

function tone(s: CardSession) {
  if (s.offline || s.value === "—") return "muted";
  if (s.percent === 0) return "empty";
  if (s.percent !== null && s.percent <= 25) return "low";
  return "normal";
}

function shortAmount({ value, percent }: CardSession) {
  if (value === "Sign in again") return "Login";
  if (percent !== null && value.endsWith("%") && value.length > 4) {
    return percent > 0 && percent < 1 ? "<1%" : Math.floor(percent) + "%";
  }
  const number = value.replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(number)) return value;
  if (number.length <= 4) return number;
  const balance = Number(number);
  // Round a big balance down. Keep the original exact figure on hover.
  for (const [divisor, suffix] of [[1e9, "B"], [1e6, "M"], [1e3, "k"]] as const) {
    if (balance >= divisor) return Math.floor(balance / divisor) + suffix;
  }
  return balance > 0 && balance < 1 ? "<1" : String(Math.floor(balance));
}

function portrait(face: HTMLElement, s: CardSession) {
  const initial = Array.from(s.name)[0]?.toUpperCase() ?? "M";
  const existing = face.querySelector("img");
  if (s.avatar && existing?.getAttribute("src") === s.avatar) return;
  face.replaceChildren(initial);
  if (!s.avatar) return;
  const image = new Image();
  image.alt = "";
  image.draggable = false;
  image.onerror = () => {
    if (image.parentElement === face) face.replaceChildren(initial);
  };
  image.src = s.avatar;
  face.replaceChildren(image);
}

function movePortrait(face: HTMLElement, before: DOMRect) {
  const after = face.getBoundingClientRect();
  if (!after.width || !before.width) return;
  // Animate a copy outside the scrolling list so the portrait isn't clipped.
  const copy = face.cloneNode(true) as HTMLElement;
  copy.classList.add("flying-face");
  Object.assign(copy.style, {
    width: after.width + "px", height: after.height + "px",
    left: after.left + "px", top: after.top + "px",
    fontSize: getComputedStyle(face).fontSize, background: getComputedStyle(face).background,
  });
  document.body.append(copy);
  face.style.visibility = "hidden";
  const anim = copy.animate([
    { transform: `translate(${before.left-after.left}px,${before.top-after.top}px) scale(${before.width/after.width})` },
    { transform: "none" },
  ], { duration: 280, easing: "cubic-bezier(.2,.74,.24,1)" });
  const finish = () => { copy.remove(); face.style.visibility = ""; };
  anim.onfinish = anim.oncancel = finish;
  return () => { anim.onfinish = anim.oncancel = null; anim.cancel(); finish(); };
}

const microphone = icon('<rect x="8" y="2.5" width="8" height="13" rx="4"/><path d="M4.5 11a7.5 7.5 0 1 0 15 0M12 19v3"/>');
const refresh = icon('<path d="M20 5v5h-5M4 19v-5h5M19.5 10a7.8 7.8 0 0 0-14-3M4.5 14a7.8 7.8 0 0 0 14 3"/>');

export function mountCard(root: HTMLElement, dispatch: Dispatch, service: CardService, logo = "/logos/muse.png") {
  root.classList.add("muse-card");
  root.innerHTML = `
    <header>
      <div class="drag"><img alt="" draggable="false"/><span class="brand">Muse</span>
        <b class="selected-name"></b><span class="subject"></span><time class="last-time"></time></div>
      <button type="button" class="refresh">${refresh}</button>
      <button type="button" class="pin" aria-pressed="false">${pin}</button>
      <button type="button" class="close">${close}</button>
    </header>
    <section class="chat" hidden>
      <div class="feed" role="region" tabindex="0"></div>
      <button type="button" class="jump" hidden></button>
      <div class="quick">
        <button type="button" class="mic" disabled aria-pressed="false">
          <span class="mic-on">${microphone}</span><span class="mic-off">${close}</span>
          <span class="mic-label"></span>
        </button>
        <span class="voice-hint" role="status"></span>
        <div class="send-mode" role="group" hidden>
          <button type="button" class="instant"></button>
          <button type="button" class="confirm"></button>
        </div>
        <div class="read-nav" hidden>
          <button type="button" class="read-jump" hidden></button>
          <button type="button" class="read-more" hidden></button>
        </div>
      </div>
      <section class="review" hidden>
        <div class="review-body" tabindex="0">
          <div class="recipient"></div>
          <div class="review-text"></div>
        </div>
        <div class="review-actions">
          <button type="button" class="discard"></button>
          <button type="button" class="send"></button>
        </div>
      </section>
    </section>
    <div class="empty"><strong>…</strong><button type="button" hidden></button></div>
    <div class="content" hidden>
      <button type="button" class="hero">
        <span class="sky" aria-hidden="true"><i></i><i></i><i></i></span>
        ${avatarHTML}
        <span class="caption"><b></b>${arrow}</span>
      </button>
      <div class="body">
        <nav class="others"></nav>
        <section class="details" aria-live="polite" aria-atomic="true">
          <div class="quota" role="group">
            <div class="label"><span></span><small class="cached" hidden></small></div>
            <strong class="amount"></strong>
            <div class="track" aria-hidden="true"><i></i>${gauge}</div>
          </div>
          <div class="reset" role="group"><div class="label">${clock}<span></span></div><strong></strong></div>
          <div class="node" role="group"><div class="label">${node}<img class="region-flag" alt="" draggable="false" hidden><span></span></div><strong></strong></div>
        </section>
      </div>
    </div>
    <div class="feedback" role="status" hidden></div>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  get<HTMLImageElement>(".drag img").src = logo;
  const hints = detailHints(root);
  const content = get(".content");
  const empty = get(".empty");
  const emptyButton = get<HTMLButtonElement>(".empty button");
  const hero = get<HTMLButtonElement>(".hero");
  const large = get(".hero .face");
  const syncTheme = portraitTheme(root);
  const pinButton = get<HTMLButtonElement>(".pin");
  const nav = get("nav");
  // Measure the list itself, excluding padding and the main portrait. Each
  // additional complete 30pt row makes another session reachable at a glance.
  new ResizeObserver(([entry]) => {
    const capacity = Math.max(3, Math.floor(entry.contentRect.height / 30));
    nav.style.setProperty("--capacity", String(capacity));
  }).observe(nav);
  const note = get(".feedback");
  let selected: string[] = [];
  let sessions = new Map<string, CardSession>();
  let english = document.documentElement.lang === "en";
  let pinned = false;
  let anims: Array<(() => void) | undefined> = [];
  let timer: number | undefined;
  const say = (zh: string, en: string) => english ? en : zh;
  function feedback(text: string) {
    note.textContent = text;
    note.hidden = false;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { note.hidden = true; }, 2300);
  }
  const chat = conversation(root, service, say, feedback, portrait);
  async function action(kind: CardAction, uuid?: string) {
    if (kind === "open" || kind === "hide") {
      hints.dismiss();
      chat.cancelInput();
    }
    try {
      await dispatch(kind, uuid);
      return true;
    } catch {
      feedback(say("操作失败，请重试", "Try again"));
      return false;
    }
  }
  function buttons() {
    label(pinButton, pinned ? say("取消置顶", "Unpin") : say("窗口置顶", "Keep on top"));
    pinButton.setAttribute("aria-pressed", String(pinned));
    label(get(".close"), say("关闭卡片", "Close card"));
    get(".drag").title = say("拖动卡片", "Drag card");
  }
  buttons();
  get(".drag").onmousedown = (e) => {
    if (e.button === 0) { e.preventDefault(); void action("drag"); }
  };
  get(".close").onclick = () => void action("hide");
  pinButton.onclick = async () => {
    pinButton.disabled = true;
    if (await action(pinned ? "unpin" : "pin")) pinned = !pinned;
    pinButton.disabled = false;
    buttons();
  };
  hero.onclick = () => {
    if (selected[0]) void action("open", selected[0]);
  };
  root.ownerDocument.addEventListener("keydown", e => {
    if (e.key !== "Escape" || root.hidden || e.repeat) return;
    const dismissed = hints.dismiss();
    if (!chat.cancelInput() && !dismissed) void action("hide");
  });

  function stopMotion() {
    hints.dismiss();
    anims.forEach(stop => stop?.());
    anims = [];
  }
  function select(index: number) {
    if (!selected[index]) return;
    note.hidden = true;
    stopMotion();
    const small = nav.children[index - 1].querySelector<HTMLElement>(".face")!;
    const from = small.getBoundingClientRect();
    const to = large.getBoundingClientRect();
    selected = promote(selected, selected[index]);
    render();
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      anims = [movePortrait(large, from), movePortrait(small, to)];
    }
  }
  let tick: number | undefined;
  const firstSeen = new Map<string, number>();
  function updateCountdown() {
    window.clearTimeout(tick);
    const s = sessions.get(selected[0]);
    if (!s) return;
    const now = Date.now();
    const {text, brief, next} = resetCountdown({
      reset: s.reset, resetAt: s.resetAt, observedAt: s.observedAt ?? firstSeen.get(s.uuid) ?? now,
    }, now, english);
    const display = get(".reset strong");
    const value = (root.classList.contains("compact") && brief) || text;
    display.classList.toggle("wide-date", value.length >= 4);
    if (display.textContent !== value) {
      const parts = /^([<≈]?)(\d+)([DH])$/.exec(value);
      if (parts) {
        const prefix = document.createElement("span"), unit = document.createElement("span");
        prefix.className = "bound";
        prefix.textContent = parts[1];
        unit.className = "unit";
        unit.textContent = parts[3];
        display.replaceChildren(prefix, parts[2], unit);
      } else display.textContent = value;
    }
    const exact = s.resetAt ? new Date(s.resetAt).toLocaleString(english ? "en-US" : "zh-CN", {
      year:"numeric", month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit", hour12:false,
    }) : s.reset;
    const countdown = text.replace(/^0D(?=\d+H$)/, "");
    hints.set(get(".reset"), get(".reset .label span").textContent!, countdown, exact === text || exact === "—" ? "" : exact);
    // Only the selected account needs a timer. No extra network or IPC traffic.
    if (Number.isFinite(next)) tick = window.setTimeout(updateCountdown, Math.max(50,next-now+20));
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) updateCountdown();
    else hints.dismiss();
  });
  function render() {
    const s = sessions.get(selected[0]);
    const compact = root.classList.contains("compact");
    get(".selected-name").textContent = s?.name ?? "Muse";
    empty.hidden = Boolean(s);
    content.hidden = get(".chat").hidden = get(".refresh").hidden = !s;
    get(".feed").setAttribute("aria-label", say("最新消息", "Recent messages"));
    chat.select(s, english);
    if (!s) {
      window.clearTimeout(tick);
      get(".empty strong").textContent = say("暂无 Muse 会话", "No Muse sessions");
      emptyButton.hidden = false;
      emptyButton.textContent = say("打开 AgentMe", "Open AgentMe");
      emptyButton.onclick = () => void action("open");
      nav.replaceChildren();
      large.replaceChildren();
      syncTheme(null);
      get(".caption b").textContent = "";
      return;
    }
    root.classList.toggle("single", selected.length === 1);
    portrait(large, s);
    syncTheme(large.querySelector("img"));
    get(".caption b").textContent = s.name;
    label(hero, say("进入会话 · ", "Open session · ") + s.name);
    const cached = isCached(s);
    get(".quota").classList.toggle("stale", cached);
    const cache = get(".cached");
    cache.hidden = !cached;
    cache.textContent = say("缓存", "Cached");
    cache.title = s.observedAt ? new Date(s.observedAt).toLocaleString(english ? "en" : "zh-CN") : say("更新时间未知", "Update time unknown");
    const quota = get(".quota");
    quota.dataset.tone = tone(s);
    get(".details").setAttribute("aria-label", s.name + say(" 的会话信息", " · session details"));
    const quotaLabel = s.extra ? say("额外剩余", "Extra left") : say("剩余额度", "Quota left");
    get(".quota .label span").textContent = quotaLabel;
    const amount = get(".amount");
    const balance = shortAmount(s);
    if (amount.textContent !== balance) {
      if (balance.endsWith("%")) {
        const percent = document.createElement("span");
        percent.className = "unit";
        percent.textContent = "%";
        amount.replaceChildren(balance.slice(0,-1), percent);
      } else amount.textContent = balance;
    }
    amount.classList.toggle("wide-value", amount.textContent.length >= 4);
    amount.classList.toggle("is-text", !s.value.endsWith("%") && s.value !== "∞" && s.value !== "—");
    hints.set(quota, quotaLabel, s.value, cached ? cache.textContent + " · " + cache.title : "");
    const level = quotaLevel(s);
    quota.dataset.level = level;
    const track = get(".track");
    track.hidden = !compact && (level === "unknown" || level === "unlimited");
    const remaining = Math.max(0, Math.min(100, s.percent || 0));
    get(".track i").style.width = remaining + "%";
    get(".track .remaining").setAttribute("stroke-dasharray", remaining + " 100");
    get(".reset .label span").textContent = s.extra ? say("周额度重置", "Plan reset") : say("重置", "Resets");
    get(".node .label span").textContent = say("节点", "Node");
    updateCountdown();
    hints.set(get(".node"), get(".node .label span").textContent!, s.node);
    get(".node strong").textContent = s.node;
    if (compact) showFlag(get<HTMLImageElement>(".region-flag"), s.node);
    nav.hidden = selected.length < 2;
    nav.classList.toggle("packed", selected.length > 3);
    nav.style.setProperty("--peers", String(selected.length - 1));
    nav.setAttribute("aria-label", say("其他会话", "Other sessions"));
    while (nav.children.length > selected.length - 1) nav.lastElementChild?.remove();
    for (let i = 1; i < selected.length; i++) {
      const item = sessions.get(selected[i])!;
      let row = nav.children[i - 1] as HTMLButtonElement | undefined;
      if (!row) {
        row = document.createElement("button");
        row.type = "button";
        row.innerHTML = avatarHTML + '<span class="mini" aria-hidden="true"><i></i></span>';
        row.onclick = () => select(i);
        nav.append(row);
      }
      row.dataset.tone = tone(item);
      const stale = isCached(item);
      const hint = [item.name, item.extra ? say("额外", "Extra") : "", item.value, stale ? say("缓存", "Cached") : ""].filter(Boolean).join(" · ");
      label(row, say("查看 ", "Preview ") + hint);
      row.classList.toggle("stale", stale);
      portrait(row.querySelector<HTMLElement>(".face")!, item);
      const bar = row.querySelector<HTMLElement>(".mini")!;
      bar.classList.toggle("unknown", item.percent === null && item.value !== "∞");
      bar.classList.toggle("unlimited", item.value === "∞");
      bar.querySelector("i")!.style.width = (item.percent ?? 0) + "%";
    }
  }
  function fit() {
    if (!root.clientWidth || !root.clientHeight) return;
    root.classList.toggle("short", root.clientHeight < 184);
    const compact = root.clientWidth < 600 || root.clientHeight < 365;
    if (root.classList.contains("compact") !== compact) {
      stopMotion();
      root.classList.toggle("compact", compact);
      if (selected.length) render();
      chat.resize();
    } else {
      chat.keepReadingPosition();
    }
  }
  fit();
  new ResizeObserver(fit).observe(root);
  // Only repaint when a live sample becomes stale, even if the manager is hidden.
  let nextExpiry: number | undefined;
  function refreshAge() {
    window.clearTimeout(nextExpiry);
    render();
    let next = Infinity;
    const now = Date.now();
    for (const s of sessions.values()) {
      if (s.observedAt && !isCached(s, now) && s.observedAt + 900000 > now)
        next = Math.min(next, s.observedAt + 900000);
    }
    if (Number.isFinite(next)) nextExpiry = window.setTimeout(refreshAge, next - now + 10);
  }
  return {
    update(data: CardSnapshot) {
      english = data.language === "en";
      root.lang = data.language;
      root.dataset.theme = data.theme;
      buttons();
      // Some older saved accounts lack an observation time. Anchor relative
      // descriptions once instead of restarting them with every snapshot.
      for (const item of data.sessions) {
        if (item.observedAt || item.resetAt) firstSeen.delete(item.uuid);
        else if (!firstSeen.has(item.uuid) || sessions.get(item.uuid)?.reset !== item.reset)
          firstSeen.set(item.uuid, Date.now());
      }
      sessions = new Map(data.sessions.map(s => [s.uuid, s]));
      for (const uuid of firstSeen.keys()) if (!sessions.has(uuid)) firstSeen.delete(uuid);
      const slots = reconcileSlots(selected, data);
      const next = data.widgetTarget ? promote(slots, data.widgetTarget) : slots;
      if (next[0] !== selected[0]) stopMotion();
      selected = next;
      refreshAge();
    },
    invalidate: chat.invalidate,
    listening: chat.listening,
    unavailable() {
      get(".empty strong").textContent = say("暂时无法连接主窗口", "Manager unavailable");
      emptyButton.hidden = false;
      emptyButton.textContent = say("重试", "Try again");
      emptyButton.onclick = () => location.reload();
    },
    feedback,
  };
}
