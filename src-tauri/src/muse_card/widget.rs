//! Opt-in WidgetKit snapshot. Only the manager can publish, never a remote
//! webview. Links can change what is visible but cannot send or start recording.
use super::{require, valid_avatar, MANAGER};
use crate::{session_manager::SessionManager, storage::normalize_uuid};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
  fs, io::{self, Write},
  os::unix::fs::{DirBuilderExt, OpenOptionsExt},
  path::{Path, PathBuf},
  sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use url::Url;

extern "C" {
  fn agentme_widget_installed() -> i32;
  fn agentme_reload_widget();
}

static INSTALLED: AtomicBool = AtomicBool::new(false);
// A widget may launch a cold app before the webview starts listening.
static REQUEST: Mutex<Option<(&'static str, String)>> = Mutex::new(None);
static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Snapshot {
  language: String,
  sessions: Vec<Session>,
  #[serde(skip_deserializing)]
  preview: Option<String>,
  #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
  valid_until: Option<u64>,
}

pub(crate) struct WidgetAccount {
  pub uuid: String,
  pub created: u64,
  pub auth: u64,
  pub expires: Option<u64>,
}

impl WidgetAccount {
  fn route(&self) -> String { route(&self.uuid, self.created, self.auth) }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Session {
  #[serde(skip_serializing)]
  uuid: String,
  #[serde(skip_serializing)]
  created_at_ms: u64,
  #[serde(skip_deserializing)]
  route: String,
  name: String,
  avatar: Option<String>,
  value: String,
  extra: bool,
  percent: Option<f64>,
  observed_at: Option<u64>,
  reset: String,
  reset_at: Option<u64>,
  region: Option<String>,
}

#[derive(Serialize, Default)]
pub(crate) struct Status {
  enabled: bool,
  action: Option<&'static str>,
  uuid: Option<String>,
}

fn sensitive(s: &str) -> bool {
  let s = s.to_lowercase();
  ["@", "://", "www.", "data:", "file:", "bearer ", "token", "api_key", "api-key",
   "api key", "passwd", "password", "otp", "passcode", "verification code", "security code", "one-time", "secret", "authorization", "cookie", "private key", "sk-",
   "验证码", "驗證碼", "密码", "密碼", "密钥", "金鑰", "口令", "令牌", "助记词", "助記詞"]
    .iter().any(|needle| s.contains(needle))
    || s.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
      .any(|word| word.len() >= 32 || (word.len() >= 7 && word.bytes().all(|b| b.is_ascii_digit())))
}

fn excerpt(text: &str) -> Option<String> {
  let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
  let text: String = text.chars().filter(|c| !c.is_control() &&
    !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')).collect();
  if text.is_empty() || sensitive(&text) || text.contains("www.") || text.contains("/Users/")
    || text.split(|c: char| !c.is_ascii_digit() && c != '.').any(|part|
       part.trim_matches('.').len() >= 6 && (part.matches('.').count() >= 3 || !part.contains('.'))) {
    return None;
  }
  Some(text.chars().take(120).collect())
}

// Bind each link to the current login. URLs contain only the action and opaque
// route. Raw account identifiers and credentials are never archived.
fn route(uuid: &str, created: u64, auth: u64) -> String {
  format!("{:x}", Sha256::digest(format!("muse-widget:{uuid}:{created}:{auth}").as_bytes()))
}

impl Snapshot {
  // Stop displaying the snapshot at the earliest known session expiry, even
  // if the user quits AgentMe before the next refresh.
  fn authorize(&mut self, accounts: &[WidgetAccount]) -> bool {
    self.valid_until = None;
    for s in &self.sessions {
      let Some(account) = accounts.iter().find(|a|
        a.uuid == s.uuid && a.created == s.created_at_ms && a.route() == s.route
      ) else { return false };
      if let Some(end) = account.expires.filter(|v| *v > 0) {
        self.valid_until = Some(self.valid_until.map_or(end, |prior| prior.min(end)));
      }
    }
    true
  }

  fn validate(&mut self) -> bool {
    if !matches!(self.language.as_str(), "zh-CN" | "en") || self.sessions.len() > 4 { return false; }
    let mut seen = std::collections::HashSet::new();
    for s in &mut self.sessions {
      if normalize_uuid(&s.uuid).as_ref() != Some(&s.uuid) || !seen.insert(s.uuid.clone())
        || s.avatar.as_deref().is_some_and(|v| !valid_avatar(v))
        || s.percent.is_some_and(|v| !(0.0..=100.0).contains(&v))
        || s.region.as_ref().is_some_and(|r| r.len() != 2 || !r.bytes().all(|b| b.is_ascii_uppercase()))
      { return false; }
      if sensitive(&s.name) || s.name.chars().any(char::is_control) { s.name = "Muse".into(); }
      s.name = s.name.chars().take(32).collect();
      for label in [&mut s.value, &mut s.reset] {
        if label.len() > 64 || sensitive(label) || label.chars().any(char::is_control) {
          *label = "—".into();
        }
      }
    }
    true
  }
}

fn parse_link(url: &Url) -> Option<(&'static str, String)> {
  let action = match url.host_str()? {
    "select" => "select",
    "open" => "open",
    "expand" => "expand",
    _ => return None,
  };
  let id = url.path().strip_prefix('/')?;
  if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit())
    || url.as_str() != format!("agentme-widget://{action}/{id}") { return None; }
  Some((action, id.to_owned()))
}

pub(crate) fn opened(app: &AppHandle, urls: &[Url]) {
  let [url] = urls else { return };
  if matches!(url.as_str(), "agentme-widget://home" | "agentme-widget://home/") {
    if let Ok(mut pending) = REQUEST.lock() { *pending = None; }
    crate::show_and_focus_main_window(app);
    let _ = app.emit_to(MANAGER, "muse-widget-request", ());
    return;
  }
  let Some(request) = parse_link(url) else { return };
  if request.0 == "open" { crate::show_and_focus_main_window(app); }
  if let Ok(mut pending) = REQUEST.lock() { *pending = Some(request); }
  let _ = app.emit_to(MANAGER, "muse-widget-request", ());
}

fn cache(app: &AppHandle) -> Result<PathBuf, String> {
  let base = app.path().cache_dir().map_err(|_| "Widget cache unavailable")?;
  Ok(base.join(format!("{}.muse-widget", app.config().identifier)).join("snapshot.json"))
}

// Atomic replacement keeps WidgetKit from ever reading a partially written
// portrait or a summary from a different session. Don't spend reload budget on identical data.
fn store(path: &Path, bytes: Option<&[u8]>) -> io::Result<bool> {
  let parent = path.parent().unwrap();
  if parent.is_symlink() || path.is_symlink() {
    return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid widget cache"));
  }
  let Some(data) = bytes else {
    return match fs::remove_file(path) {
      Ok(()) => Ok(true),
      Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
      Err(err) => Err(err),
    };
  };
  fs::DirBuilder::new().recursive(true).mode(0o700).create(parent)?;
  if fs::metadata(path).is_ok_and(|m| m.len() == data.len() as u64)
    && fs::read(path).is_ok_and(|old| old == data) { return Ok(false); }
  let temp = parent.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
  let mut f = fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(&temp)?;
  if let Err(e) = f.write_all(data).and_then(|_| fs::rename(&temp, path)) {
    let _ = fs::remove_file(temp);
    return Err(e);
  }
  Ok(true)
}

fn commit(path: &Path, data: Option<&[u8]>) -> Result<(), String> {
  if store(path, data).map_err(|_| "Widget cache unavailable")? {
    // SAFETY: no pointers cross this bridge; WidgetCenter schedules its own work.
    unsafe { agentme_reload_widget() };
  }
  Ok(())
}

#[tauri::command]
pub(crate) async fn muse_widget_status(
  app: AppHandle, webview: Webview, mgr: State<'_, Arc<SessionManager>>,
) -> Result<Status, String> {
  require(&webview, MANAGER)?;
  let _guard = SYNC.lock().await;
  INSTALLED.store(false, Ordering::Release);
  // SAFETY: the bridge returns a plain status from WidgetCenter. Its bounded wait runs off main.
  let presence = tauri::async_runtime::spawn_blocking(|| unsafe { agentme_widget_installed() })
    .await.unwrap_or(-1);
  let enabled = presence == 1;
  INSTALLED.store(enabled, Ordering::Release);
  let request = REQUEST.lock().ok().and_then(|mut pending| pending.take());
  if !enabled {
    commit(&cache(&app)?, None)?;
    return Ok(Status::default());
  }
  if let Some((action, token)) = request {
    if let Some(account) = mgr.widget_accounts().await.into_iter().find(|a| a.route() == token) {
      return Ok(Status { enabled, action: Some(action), uuid: Some(account.uuid) });
    }
  }
  Ok(Status { enabled, ..Status::default() })
}

#[tauri::command]
pub(crate) async fn publish_muse_widget(
  app: AppHandle, webview: Webview, mgr: State<'_, Arc<SessionManager>>, mut snapshot: Snapshot,
) -> Result<(), String> {
  require(&webview, MANAGER)?;
  let _guard = SYNC.lock().await;
  if !INSTALLED.load(Ordering::Acquire) || !snapshot.validate() { return Err("Widget unavailable".into()); }
  let path = cache(&app)?;
  let eligible = mgr.widget_accounts().await;
  for s in &mut snapshot.sessions {
    let Some(account) = eligible.iter().find(|a| a.uuid == s.uuid && a.created == s.created_at_ms) else {
      return commit(&path, None);
    };
    s.route = account.route();
  }
  if let Some(first) = snapshot.sessions.first() {
    snapshot.preview = mgr.widget_last_reply(&app, &first.uuid).await.as_deref().and_then(excerpt);
    // The user may have removed a profile while the webview was being queried.
    let latest = mgr.widget_accounts().await;
    if !snapshot.authorize(&latest) { return commit(&path, None); }
  }
  let bytes = serde_json::to_vec(&snapshot).map_err(|_| "Invalid widget snapshot")?;
  commit(&path, Some(&bytes))
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::{json, Value};
  use std::os::unix::fs::{symlink, PermissionsExt};

  const ID: &str = "a42ec32a-e59e-4d4d-ad36-b2e239b8be42";

  fn input() -> Value {
    json!({"language":"zh-CN","sessions":[{
      "uuid":ID, "createdAtMs":1200, "name":"橘子", "value":"42%", "extra":false, "percent":42,
      "region":"SG", "reset":"1D8H", "resetAt":null, "avatar":null, "observedAt":null
    }]})
  }

  #[test]
  fn projection_is_strict_and_does_not_archive_identifiers() {
    let mut snapshot: Snapshot = serde_json::from_value(input()).unwrap();
    assert!(snapshot.validate());
    snapshot.sessions[0].route = route(ID, 1200, 1);
    let data = serde_json::to_string(&snapshot).unwrap();
    assert!(!data.contains(ID) && !data.contains("createdAtMs") && !data.contains("uuid"));
    assert!(data.contains("橘子") && data.contains("1D8H") && data.contains("42%"));
    for field in ["node", "password", "route", "messages"] {
      let mut forged = input();
      forged["sessions"][0][field] = json!("not allowed");
      assert!(serde_json::from_value::<Snapshot>(forged).is_err());
    }
    let mut forged = input();
    for field in ["preview", "validUntil"] {
      forged[field] = json!("not allowed");
      assert!(serde_json::from_value::<Snapshot>(forged.clone()).is_err());
      forged = input();
    }
  }

  #[test]
  fn only_current_logins_are_archived_until_the_first_expiry() {
    let mut data = input();
    let other = "27caf0f5-b4b8-4ce9-b499-672eb2ea9e6e";
    let mut next = input()["sessions"][0].clone();
    next["uuid"] = json!(other);
    data["sessions"].as_array_mut().unwrap().push(next);
    let mut snapshot: Snapshot = serde_json::from_value(data).unwrap();
    assert!(snapshot.validate());
    let mut accounts = [ID, other].map(|id| WidgetAccount {
      uuid: id.into(), created: 1200, auth: 3, expires: Some(9000),
    });
    for (s, account) in snapshot.sessions.iter_mut().zip(&accounts) { s.route = account.route(); }
    accounts[1].expires = Some(8000);
    assert!(snapshot.authorize(&accounts));
    assert_eq!(snapshot.valid_until, Some(8000));
    accounts[1].expires = None;
    assert!(snapshot.authorize(&accounts));
    assert_eq!(snapshot.valid_until, Some(9000));
    accounts[0].auth = 4;
    assert!(!snapshot.authorize(&accounts));
    assert!(!snapshot.authorize(&accounts[1..]));
  }

  #[test]
  fn refuses_remote_portraits_and_ambiguous_or_malformed_sessions() {
    for (key, bad) in [
      ("avatar", json!("https://example.invalid/p.png")), ("percent", json!(101)),
      ("region", json!("abc")), ("uuid", json!("")), ("avatar", json!("data:image/svg+xml;base64,PHN2Zz4=")),
    ] {
      let mut data = input();
      data["sessions"][0][key] = bad;
      assert!(!serde_json::from_value::<Snapshot>(data).unwrap().validate());
    }
    let mut two = input();
    two["sessions"] = json!([input()["sessions"][0], input()["sessions"][0]]);
    assert!(!serde_json::from_value::<Snapshot>(two).unwrap().validate());
  }

  #[test]
  fn supports_only_navigation_for_fresh_opaque_links() {
    let token = route(ID, 1, 1);
    assert_ne!(token, route(ID, 1, 2));
    assert_ne!(token, route(ID, 2, 1));
    for action in ["select", "expand", "open"] {
      let url = Url::parse(&format!("agentme-widget://{action}/{token}")).unwrap();
      assert_eq!(parse_link(&url), Some((action, token.clone())));
    }
    for bad in [
      format!("https://open/{token}"), format!("agentme-widget://select/{token}?send=1"),
      format!("agentme-widget://open/{token}#foo"), format!("agentme-widget://send/{token}"),
      format!("agentme-widget://user@expand/{token}"), format!("agentme-widget://open/{ID}"),
    ] {
      assert!(parse_link(&Url::parse(&bad).unwrap()).is_none());
    }
  }

  #[test]
  fn redacts_sensitive_replies_before_archiving() {
    for text in ["", "https://example.invalid/", "验证码 123456", "Your verification code is 123456",
      "OTP 123456", "Bearer\nabc", "192.0.2.1:1234", "user@example.invalid", "api_key=value",
      "1".repeat(80).as_str(), "密\u{200b}码是 xyz"] {
      assert_eq!(excerpt(text), None);
    }
    assert_eq!(excerpt("  明天\n  还去吗？  ").as_deref(), Some("明天 还去吗？"));
    assert_eq!(excerpt(&"芽".repeat(500)).unwrap().chars().count(), 120);
  }

  #[test]
  fn snapshot_replacement_is_private_and_removal_idempotent() {
    let dir = std::env::temp_dir().join(format!("muse-widget-test-{}", uuid::Uuid::new_v4()));
    let path = dir.join("snapshot.json");
    assert!(store(&path, Some(b"first")).unwrap());
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
    assert!(!store(&path, Some(b"first")).unwrap());
    assert!(store(&path, Some(b"second")).unwrap());
    assert_eq!(fs::read(&path).unwrap(), b"second");
    assert!(store(&path, None).unwrap());
    assert!(!store(&path, None).unwrap());
    symlink(dir.join("elsewhere"), &path).unwrap();
    assert!(store(&path, Some(b"third")).is_err());
    assert!(!dir.join("elsewhere").exists());
    fs::remove_file(&path).unwrap();
    fs::remove_dir(dir).unwrap();
  }
}
