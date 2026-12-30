//! A single local Muse card. The manager owns account state and handles account switches.
use crate::session_manager::SessionManager;
use std::sync::Arc;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Webview};
use url::Url;

#[cfg(target_os = "macos")]
#[path = "muse_card/widget.rs"]
pub(crate) mod widget;

pub(crate) const CARD: &str = "muse-card";
const MANAGER: &str = "manager";
const WIDTH: f64 = 344.;
const HEIGHT: f64 = 164.;
#[cfg(target_os = "macos")]
const CORNER_RADIUS: f64 = 20.;
static LIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn local_page(url: &Url, page: &str) -> bool {
  let local = matches!((url.scheme(), url.host_str(), url.port()),
    ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None))
    || (cfg!(dev) && url.origin().ascii_serialization() == "http://localhost:1420");
  local && url.username().is_empty() && url.password().is_none() && match page {
    CARD => url.path() == "/muse-card.html",
    // Tauri resolves App("index.html") to tauri://localhost on macOS.
    // Unlike HTTP, the custom scheme can have an empty root path.
    MANAGER => matches!(url.path(), "" | "/" | "/index.html"),
    _ => false,
  }
}

fn allowed(page: &str, window: &str, label: &str, url: &Url) -> bool {
  label == page && matches!((page, window), (MANAGER, "main") | (CARD, CARD))
    && local_page(url, page)
}

fn require(webview: &Webview, page: &str) -> Result<(), String> {
  if !webview.url().is_ok_and(|url| allowed(page, webview.window().label(), webview.label(), &url)) {
    return Err("桌面卡片来源无效".into());
  }
  Ok(())
}

// Reject accidentally forwarded manager state, proxy credentials or chat history.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CardSnapshot {
  language: String,
  theme: String,
  active_uuid: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  widget_target: Option<String>,
  sessions: Vec<CardSession>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CardSession {
  uuid: String,
  name: String,
  avatar: Option<String>,
  value: String,
  percent: Option<f64>,
  extra: bool,
  observed_at: Option<f64>,
  reset: String,
  reset_at: Option<u64>,
  node: String,
  offline: bool,
}

fn valid_avatar(value: &str) -> bool {
  use base64::Engine;
  let Some((kind, bytes)) = value.split_once(',') else { return false };
  value.len() <= 60_000 && !bytes.is_empty()
    && matches!(kind, "data:image/png;base64" | "data:image/jpeg;base64"
      | "data:image/gif;base64" | "data:image/webp;base64")
    && base64::engine::general_purpose::STANDARD.decode(bytes).is_ok()
}

impl CardSnapshot {
  fn valid(&self) -> bool {
    matches!(self.language.as_str(), "zh-CN" | "en")
      && matches!(self.theme.as_str(), "light" | "dark")
      && self.sessions.iter().all(|s| s.avatar.as_deref().is_none_or(valid_avatar))
  }
}

#[tauri::command]
pub(crate) async fn show_muse_card(app: AppHandle, webview: Webview) -> Result<(), String> {
  require(&webview, MANAGER)?;
  show(&app).await
}

#[tauri::command]
pub(crate) async fn publish_muse_card(
  app: AppHandle,
  webview: Webview,
  snapshot: CardSnapshot,
) -> Result<(), String> {
  require(&webview, MANAGER)?;
  if !snapshot.valid() { return Err("桌面卡片数据无效".into()); }
  if let Some(card) = app.get_webview_window(CARD) {
    #[cfg(target_os = "macos")]
    sync_card_appearance(&card, snapshot.theme == "dark");
    card.emit_to(CARD, "muse-card-state", &snapshot).map_err(|_| "桌面卡片更新失败")?;
  }
  Ok(())
}

// Only send an invalidation. Message text stays in the requested, verified session.
pub(crate) fn history_changed(app: &AppHandle, uuid: Option<&str>) {
  if LIVE.load(std::sync::atomic::Ordering::Relaxed) {
    let _ = app.emit_to(CARD, "muse-card-history-changed", uuid);
  }
}

#[tauri::command]
pub(crate) async fn read_muse_card_history(
  app: AppHandle, webview: Webview, mgr: tauri::State<'_, Arc<SessionManager>>,
  uuid: String, latest_only: bool,
) -> Result<serde_json::Value, String> {
  require(&webview, CARD)?;
  mgr.muse_card_history(&app, &uuid, if latest_only { 1 } else { 30 }).await
}

#[tauri::command]
pub(crate) async fn prewarm_muse_card(
  app: AppHandle, webview: Webview, mgr: tauri::State<'_, Arc<SessionManager>>, uuid: String,
) -> Result<(), String> {
  require(&webview, CARD)?;
  mgr.prewarm_muse_card(&app, &uuid).await.map_err(|_| "unavailable".to_string())
}

#[cfg(target_os = "macos")]
#[path = "muse_card/speech_macos.rs"]
mod speech;
#[cfg(windows)]
#[path = "muse_card/speech_windows.rs"]
mod speech;

struct Recording {
  ticket: String,
  cancelled: Arc<std::sync::atomic::AtomicBool>,
}
static RECORDING: std::sync::Mutex<Option<Recording>> = std::sync::Mutex::new(None);

fn cancel_recording(ticket: Option<&str>) {
  if let Ok(current) = RECORDING.lock() {
    if let Some(recording) = current.as_ref().filter(|r| ticket.is_none_or(|s| r.ticket == s)) {
      recording.cancelled.store(true, std::sync::atomic::Ordering::Release);
    }
  }
}

// Always release the single recording slot, even if its IPC future is dropped.
struct RecordingGuard(Arc<std::sync::atomic::AtomicBool>);

impl Drop for RecordingGuard {
  fn drop(&mut self) {
    self.0.store(true, std::sync::atomic::Ordering::Release);
    if let Ok(mut current) = RECORDING.lock() {
      if current.as_ref().is_some_and(|r| Arc::ptr_eq(&r.cancelled, &self.0)) {
        *current = None;
      }
    }
  }
}

fn short_text(text: &str) -> bool {
  !text.trim().is_empty() && text.chars().count() <= 280 && !text.chars().any(char::is_control)
}

#[tauri::command]
pub(crate) async fn dictate_muse_card(
  webview: Webview, ticket: String, english: bool,
) -> Result<String, String> {
  require(&webview, CARD)?;
  if ticket.len() != 32 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) {
    return Err("invalid".into());
  }
  let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
  {
    let mut current = RECORDING.lock().map_err(|_| "failed")?;
    if current.is_some() { return Err("busy".into()); }
    *current = Some(Recording { ticket: ticket.clone(), cancelled: cancelled.clone() });
  }
  // Run one utterance only. No audio, transcripts or account data go into logs.
  let _guard = RecordingGuard(cancelled.clone());
  // A permission dialog can precede the first audio buffer. Report readiness only
  // after the native input starts and bind it to this particular click.
  let (started, ready) = tokio::sync::oneshot::channel();
  let recognition = speech::recognize(english, cancelled.clone(), started);
  tokio::pin!(recognition);
  let result = tokio::select! {
    result = &mut recognition => result,
    signal = ready => {
      if signal.is_ok() && !cancelled.load(std::sync::atomic::Ordering::Acquire) {
        let _ = webview.emit_to(CARD, "muse-card-listening", ticket);
      }
      recognition.await
    }
  };
  if cancelled.load(std::sync::atomic::Ordering::Acquire) { return Err("cancelled".into()); }
  let text = result?.split_whitespace().collect::<Vec<_>>().join(" ");
  if !short_text(&text) { return Err("empty".into()); }
  Ok(text)
}

#[tauri::command]
pub(crate) async fn cancel_muse_card_dictation(webview: Webview, ticket: String) -> Result<(), String> {
  require(&webview, CARD)?;
  cancel_recording(Some(&ticket));
  Ok(())
}

#[tauri::command]
pub(crate) async fn send_muse_card_reply(
  app: AppHandle, webview: Webview, mgr: tauri::State<'_, Arc<SessionManager>>,
  uuid: String, source: String, revision: String, text: String,
) -> Result<(), String> {
  require(&webview, CARD)?;
  if !short_text(&text) || revision.is_empty() || revision.len() > 64 {
    return Err("invalid".into());
  }
  match source.as_str() {
    "direct" => mgr.send_muse_card_direct(app, uuid, revision, text).await.map_err(|_| "stale".into()),
    "web" => mgr.send_muse_card_web(&app, &uuid, &revision, &text).await,
    _ => Err("invalid".into()),
  }
}

#[tauri::command]
pub(crate) async fn muse_card_action(
  app: AppHandle,
  webview: Webview,
  action: String,
  uuid: Option<String>,
) -> Result<(), String> {
  require(&webview, CARD)?;
  let window = app.get_webview_window(CARD).ok_or("桌面卡片已关闭")?;
  match action.as_str() {
    "ready" => app.emit_to(MANAGER, "muse-card-ready", ()),
    "open" => {
      crate::show_and_focus_main_window(&app);
      let Some(id) = uuid.filter(|id| !id.trim().is_empty()) else { return Ok(()) };
      app.emit_to(MANAGER, "muse-card-open", id)
    }
    "pin" => window.set_always_on_top(true),
    "unpin" => window.set_always_on_top(false),
    "hide" => { cancel_recording(None); window.close() },
    "drag" => window.start_dragging(),
    _ => return Err("未知的桌面卡片操作".into()),
  }.map_err(|_| "桌面卡片操作失败".into())
}

pub(crate) async fn show(app: &AppHandle) -> Result<(), String> {
  // Both the tray and the manager can request a window at the same time.
  let _opening = OPENING.lock().await;
  if let Some(window) = app.get_webview_window(CARD) {
    window.show().and_then(|_| window.set_focus()).map_err(|_| "桌面卡片显示失败")?;
    return app.emit_to(MANAGER, "muse-card-ready", ()).map_err(|_| "桌面卡片刷新失败".into());
  }
  let builder = tauri::WebviewWindowBuilder::new(app, CARD, tauri::WebviewUrl::App("muse-card.html".into()))
    .title("Muse · AgentMe")
    .inner_size(WIDTH, HEIGHT)
    .min_inner_size(WIDTH, HEIGHT)
    .resizable(true)
    .maximizable(false)
    .minimizable(false)
    .visible(false)
    .always_on_top(false)
    .on_navigation(|url| local_page(url, CARD))
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .disable_drag_drop_handler();
  #[cfg(windows)]
  let builder = builder.decorations(false).skip_taskbar(true)
    // Keep WebView2's environment options consistent with the main webview.
    .additional_browser_args(crate::platform::WINDOWS_WEBVIEW2_PERF_ARGS);
  #[cfg(target_os = "macos")]
  let builder = {
    use tauri::window::{Effect, EffectState, EffectsBuilder};
    // Attach one native surface behind the card at creation. Tauri falls back
    // to NSVisualEffectView on systems without NSGlassEffectView (macOS < 26).
    // Keep the WKWebView in its original host throughout focus and resize.
    let material = EffectsBuilder::new()
      .effects([Effect::LiquidGlassRegular, Effect::Popover])
      .state(EffectState::Active)
      .radius(CORNER_RADIUS)
      .build();
    builder.decorations(false).transparent(true).shadow(true).accept_first_mouse(true)
      .effects(material)
      .initialization_script("window.__MUSE_CARD_APPKIT__ = true")
  };
  let window = builder.build().map_err(|error| {
    crate::applog!("[muse_card] window creation failed: {error}");
    "桌面卡片创建失败"
  })?;
  #[cfg(target_os = "macos")]
  clip_card_surface(&window);
  #[cfg(windows)]
  crate::platform::lock_windows_manager_webview_zoom(window.as_ref(), 1.0);
  LIVE.store(true, std::sync::atomic::Ordering::Relaxed);
  let handle = app.clone();
  window.on_window_event(move |event| {
    if let tauri::WindowEvent::Destroyed = event {
      cancel_recording(None);
      LIVE.store(false, std::sync::atomic::Ordering::Relaxed);
      let _ = handle.emit_to(MANAGER, "muse-card-closed", ());
    }
  });
  window.show().map_err(|_| "桌面卡片显示失败".into())
}

// Clip the shared host, including WebKit's edge pixels. Otherwise AppKit
// can draw a rectangular shadow outside the material during live resizing.
#[cfg(target_os = "macos")]
fn clip_card_surface(card: &tauri::WebviewWindow) {
  let window = card.clone();
  let _ = card.run_on_main_thread(move || {
    let Ok(handle) = window.ns_window() else { return };
    // SAFETY: ns_window belongs to this live Tauri window on the main thread.
    let native = unsafe { &*handle.cast::<objc2_app_kit::NSWindow>() };
    if let Some(host) = native.contentView() {
      host.setWantsLayer(true);
      if let Some(layer) = host.layer() {
        layer.setCornerRadius(CORNER_RADIUS);
        layer.setMasksToBounds(true);
        native.invalidateShadow();
      }
    }
  });
}

// Keep text and the native material in the same appearance when AgentMe
// overrides the system setting. Never change the appearance of NSApp.
#[cfg(target_os = "macos")]
fn sync_card_appearance(window: &tauri::WebviewWindow, dark: bool) {
  use objc2_app_kit::{NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSWindow};
  let card = window.clone();
  let _ = window.run_on_main_thread(move || {
    let Ok(handle) = card.ns_window() else { return };
    // SAFETY: the live window owns the NSWindow on the main thread. The AppKit
    // appearance constants are available on all supported macOS versions.
    let window = unsafe { &*handle.cast::<NSWindow>() };
    let name = unsafe { if dark { NSAppearanceNameDarkAqua } else { NSAppearanceNameAqua } };
    if !window.appearance().is_some_and(|a| &*a.name() == name) {
      if let Some(appearance) = NSAppearance::appearanceNamed(name) {
        window.setAppearance(Some(&appearance));
      }
    }
  });
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::{json, Value};

  #[test]
  fn cancellation_targets_one_recording_and_releases_the_slot() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let flag = Arc::new(AtomicBool::new(false));
    {
      let _guard = RecordingGuard(flag.clone());
      *RECORDING.lock().unwrap() = Some(Recording { ticket: "next".into(), cancelled: flag.clone() });
      cancel_recording(Some("previous"));
      assert!(!flag.load(Ordering::Acquire));
      cancel_recording(Some("next"));
      assert!(flag.load(Ordering::Acquire));
    }
    assert!(RECORDING.lock().unwrap().is_none());
  }

  #[test]
  fn limits_replies_to_a_single_short_utterance() {
    assert!(short_text("明天出一份清单"));
    assert!(short_text(&"测".repeat(280)));
    assert!(!short_text(&"测".repeat(281)));
    for input in ["", "   ", "two\nlines", "a\0b"] { assert!(!short_text(input)); }
  }

  #[test]
  fn requires_the_correct_local_page_webview_and_window() {
    for origin in ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"] {
      let root = Url::parse(origin).unwrap();
      assert!(allowed(MANAGER, "main", MANAGER, &root));
      assert!(!allowed(CARD, CARD, CARD, &root));
      let card = Url::parse(&format!("{origin}/muse-card.html")).unwrap();
      let manager = Url::parse(&format!("{origin}/index.html")).unwrap();
      assert!(allowed(CARD, CARD, CARD, &card));
      assert!(allowed(MANAGER, "main", MANAGER, &manager));
      assert!(!allowed(MANAGER, CARD, CARD, &card));
      assert!(!allowed(CARD, CARD, MANAGER, &card));
      assert!(!allowed(CARD, "main", CARD, &card));
      assert!(!allowed(CARD, CARD, CARD, &manager));
      assert!(!allowed(MANAGER, "main", MANAGER, &card));
    }
    for url in [
      "https://tauri.localhost.invalid/muse-card.html",
      "https://user@tauri.localhost/muse-card.html",
      "tauri://localhost/desktop-draft.html",
      "http://localhost:1421/muse-card.html",
    ] {
      assert!(!local_page(&Url::parse(url).unwrap(), CARD));
    }
  }

  #[test]
  fn card_cannot_request_manager_data_or_publish_events() {
    let card: Value = serde_json::from_str(include_str!("../capabilities/muse-card.json")).unwrap();
    let manager: Value = serde_json::from_str(include_str!("../capabilities/muse-card-manager.json")).unwrap();
    for cap in [&card, &manager] {
      assert_eq!(cap["platforms"], json!(["macOS", "windows"]));
      assert_eq!(cap["local"], true);
      assert!(cap.get("windows").is_none() && cap.get("remote").is_none());
    }
    assert_eq!(card["webviews"], json!([CARD]));
    assert_eq!(card["permissions"], json!([
      "core:event:allow-listen", "core:event:allow-unlisten", "allow-muse-card-action",
      "allow-prewarm-muse-card",
      "allow-cancel-muse-card-dictation",
      "allow-dictate-muse-card",
      "allow-send-muse-card-reply",
      "allow-read-muse-card-history"
    ]));
    assert_eq!(manager["webviews"], json!([MANAGER]));
    assert_eq!(manager["permissions"], json!(["allow-show-muse-card", "allow-publish-muse-card"]));
  }

  #[test]
  fn only_accepts_the_card_projection_and_inline_raster_avatars() {
    let mut state = json!({
      "language": "zh-CN", "theme": "light", "activeUuid": "a",
      "sessions": [{
        "uuid":"a", "name":"Muse", "avatar":null, "value":"80%", "percent":80,
        "extra":false, "observedAt":null, "reset":"—", "node":"JP", "offline":false
      }]
    });
    let valid = |state: &Value| serde_json::from_value::<CardSnapshot>(state.clone())
      .is_ok_and(|snapshot| snapshot.valid());
    assert!(valid(&state));
    state["sessions"][0]["avatar"] = json!("data:image/png;base64,iVBORw0KGgo=");
    assert!(valid(&state));
    state["sessions"][0]["proxy"] = json!({});
    assert!(!valid(&state));
    state["sessions"][0].as_object_mut().unwrap().remove("proxy");
    state["accounts"] = json!([]);
    assert!(!valid(&state));
    assert!(!valid_avatar("https://example.invalid/photo.png"));
    assert!(!valid_avatar("data:image/svg+xml;base64,PHN2Zy8+"));
    assert!(!valid_avatar("data:image/png;base64,%%%"));
    assert!(!valid_avatar(&format!("data:image/jpeg;base64,{}", "A".repeat(60_000))));
  }
}
