import type { invoke as invokeNative } from "@tauri-apps/api/core";
import type { ManagerSnapshot } from "../types";
import { networkAccounts } from "../views/museNetwork";
import { projectCard, promote } from "./model";
import { cardRegion } from "./region";
import { resetCountdown } from "./reset";

interface WidgetStatus {
  enabled: boolean;
  action?: "select" | "open" | "expand" | null;
  uuid?: string | null;
}

function available(state: ManagerSnapshot) {
  if (!state.providers.some(p => p.id === "muse" && p.enabled)) return [];
  const conflicts = new Set(state.conflicts?.map(c => c.uuid));
  return networkAccounts(state)
    .filter(a => a.uuid && Number.isSafeInteger(a.createdAtMs) && a.createdAtMs >= 0 && !conflicts.has(a.uuid))
    .map(a => a.uuid);
}

function widgetSlots(state: ManagerSnapshot, pinned: string[], last: Snapshot | null, select?: string | null) {
  const ids = available(state);
  const preferred = [state.activeAccount, state.lastCommitted]
    .find(k => k?.providerId === "muse" && ids.includes(k.uuid));
  const keep = ids.includes(pinned[0]);
  const swap = select && ids.includes(select);
  // Swap the positions the user saw, even if the manager just switched.
  const first = swap && last ? last.sessions.map(s => s.uuid)
    : keep ? pinned : preferred ? [preferred.uuid] : [];
  const slots = [...new Set([...first.filter(id => ids.includes(id)), ...ids])];
  const visible = (swap ? promote(slots, select) : slots).slice(0, 4);
  return { visible, pinned: keep || swap ? visible : [] };
}

type ResetAnchor = { createdAtMs: number; reset: string; at: number };

function projectWidget(state: ManagerSnapshot, slots: string[], firstSeen: Map<string, ResetAnchor>) {
  // Preserve account order for duplicate-name suffixes, even after a swap.
  const accounts = state.accounts.filter(a => a.providerId === "muse" && slots.includes(a.uuid));
  const card = projectCard({ ...state, accounts }, "light");
  const now = Date.now();
  for (const id of firstSeen.keys()) if (!slots.includes(id)) firstSeen.delete(id);
  const sessions = slots.map(id => {
    const { createdAtMs } = accounts.find(a => a.uuid === id)!;
    const { uuid, name, avatar, percent, value, extra, reset, resetAt, observedAt, node } =
      card.sessions.find(s => s.uuid === id)!;
    // Legacy relative times need a stable start. This local fallback does not
    // make the quota fresher and must not survive an account replacement.
    const anchor = firstSeen.get(uuid);
    if (observedAt || resetAt) firstSeen.delete(uuid);
    else if (anchor?.createdAtMs !== createdAtMs || anchor.reset !== reset) {
      firstSeen.set(uuid, { createdAtMs, reset, at: now });
    }
    const clock = resetCountdown({
      reset, resetAt, observedAt: observedAt || firstSeen.get(uuid)?.at || now,
    }, now, card.language === "en");
    return { uuid, createdAtMs, name, avatar, percent, value, extra, reset: clock.text,
      resetAt, observedAt, region: cardRegion(node) };
  });
  return { language: card.language, sessions };
}

// Keep the active topic and message identity local. Rust reads the reply.
function previewKey(state: ManagerSnapshot, uuid: string | undefined) {
  if (!uuid) return "";
  const chat = state.cueDirectChats?.find(c => c.providerId === "muse" && c.accountUuid === uuid);
  if (!chat) return "";
  const tail = chat.messages.at(-1);
  return JSON.stringify([chat.activeTopicId, tail?.id, tail?.role, tail?.status]);
}

type Snapshot = ReturnType<typeof projectWidget>;
function unchanged(last: Snapshot | null, next: Snapshot) {
  return last?.language === next.language && last.sessions.length === next.sessions.length
    && last.sessions.every((s, i) =>
      (Object.keys(s) as (keyof typeof s)[]).every(key => s[key] === next.sessions[i][key]));
}

export function widgetPublisher(
  read: () => ManagerSnapshot | null,
  invoke: typeof invokeNative,
  open: (uuid: string) => Promise<void>,
  expand: (uuid: string) => Promise<void>,
) {
  let poll: ReturnType<typeof setInterval> | undefined;
  let delay: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let busy = false;
  let pending: "check" | "refresh" | null = null;
  let enabled = false;
  let pinned: string[] = [];
  let last: Snapshot | null = null;
  let lastPreview = "";
  const firstSeen = new Map<string, ResetAnchor>();

  function stop() {
    ++generation;
    clearInterval(poll);
    clearTimeout(delay);
    poll = delay = undefined;
    pending = last = null;
    pinned = [];
    firstSeen.clear();
    lastPreview = "";
    enabled = false;
  }

  function current(token: number) {
    if (token !== generation) return null;
    const state = read();
    if (state?.platform === "macos") return state;
    stop();
    return null;
  }

  // Serialize status, actions and publication. Queue only intent, never a
  // manager snapshot: the account may have logged out during the last IPC.
  async function flush() {
    if (busy || !pending) return;
    const check = pending === "check";
    const token = generation;
    pending = null;
    busy = true;
    try {
      let select: string | null | undefined;
      if (check) {
        if (!current(token)) return;
        enabled = false;
        const status = await invoke<WidgetStatus>("muse_widget_status");
        const state = current(token);
        if (!state) return;
        enabled = status?.enabled === true;
        if (!enabled) {
          last = null;
          pinned = [];
          firstSeen.clear();
          lastPreview = "";
          return;
        }
        const { action, uuid } = status;
        if (action === "select") select = uuid;
        if (uuid && (action === "open" || action === "expand") && available(state).includes(uuid)) {
          await (action === "open" ? open : expand)(uuid);
        }
      }
      const state = current(token);
      if (!state || !enabled) return;
      const slots = widgetSlots(state, pinned, last, select);
      pinned = slots.pinned;
      const snapshot = projectWidget(state, slots.visible, firstSeen);
      const preview = previewKey(state, slots.visible[0]);
      // Periodic checks also refresh the native preview when only chat changed.
      if (!check && lastPreview === preview && unchanged(last, snapshot)) return;
      await invoke("publish_muse_widget", { snapshot });
      if (token === generation) {
        last = snapshot;
        lastPreview = preview;
      }
    } catch {
      // Retry on the next tick. Never replay a consumed action.
      if (token === generation) last = null;
    } finally {
      busy = false;
      if (pending) void flush();
    }
  }

  function wake() {
    if (poll === undefined) return;
    clearTimeout(delay);
    delay = undefined;
    pending = "check";
    void flush();
  }
  function refresh() {
    if (!enabled || delay !== undefined || pending) return;
    // Keep the first deadline even if streaming keeps the renderer busy.
    delay = setTimeout(() => {
      delay = undefined;
      pending = "refresh";
      void flush();
    }, 500);
  }
  function start() {
    if (poll !== undefined || read()?.platform !== "macos") return;
    poll = setInterval(wake, 25_000);
    wake();
  }
  return { start, refresh, wake, stop };
}
