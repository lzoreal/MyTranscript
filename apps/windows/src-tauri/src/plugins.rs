
use std::collections::HashMap;
use ed25519_dalek::{Signature, VerifyingKey, Verifier};
use sha2::{Digest, Sha256};
use tauri::Manager;

use crate::AppState;

const PLUGIN_PUBKEYS: [&str; 2] = [
    "18f069b154b7261b16d76858ecda75f48904f268f9f9984aa49624d6312b49bd",
    "baa2a15a052526023e3edecc464fdc1c4e46e4d395c40d96b5d7cbce9d6d6585",
];

// 插件根目录：Windows 沿用 ProgramData（历史数据在那儿）；
// 安卓/iOS 没有 ProgramData，回落到 C:\ProgramData 会直接 Read-only（os error 30），
// 所以启动时由 setup 传一个可写根进来（app_data_dir/plugins）。
static ROOT_OVERRIDE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

pub fn set_root(path: std::path::PathBuf) {
    let _ = ROOT_OVERRIDE.set(path);
}

include!(concat!(env!("OUT_DIR"), "/plugin_assets.rs"));

/// 把编进二进制的内置插件写到可写目录（只在缺失时写，不覆盖用户改过的）。
pub fn deploy_embedded_plugins() -> Result<usize, String> {
    let root = plugins_root()?;
    let mut written = 0usize;
    for (rel, content) in EMBEDDED_PLUGINS {
        let path = root.join(rel);
        if path.exists() {
            continue;
        }
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(&path, content).map_err(|e| format!("写内置插件 {rel} 失败：{e}"))?;
        written += 1;
    }
    // 标记内置：前端据此豁免授权弹窗、显示「内置」
    for (rel, _) in EMBEDDED_PLUGINS {
        if let Some(first) = rel.split('/').next() {
            let marker = root.join(first).join(".builtin");
            if let Some(parent) = marker.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if !marker.exists() {
                let _ = std::fs::write(&marker, b"");
            }
        }
    }
    Ok(written)
}

/// 首次部署后给字幕/学习两个核心插件一个默认开启状态（用户关掉后不再复写）。
pub fn ensure_default_enabled() -> Result<(), String> {
    let root = plugins_root()?;
    let mut map = read_plugin_enabled(&root);
    let mut changed = false;
    for id in ["subtitles", "study"] {
        if !map.contains_key(id) {
            map.insert(id.to_string(), true);
            changed = true;
        }
    }
    if changed {
        write_plugin_enabled(&root, &map)?;
    }
    Ok(())
}

pub fn plugins_root() -> Result<std::path::PathBuf, String> {
    let root = match ROOT_OVERRIDE.get() {
        Some(p) => p.clone(),
        None => {
            let program_data = std::env::var("ProgramData")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|_| std::path::PathBuf::from("C:\\ProgramData"));
            program_data.join("MyTranscript").join("plugins")
        }
    };
    std::fs::create_dir_all(&root).map_err(|e| format!("创建插件目录失败：{e}"))?;
    Ok(root)
}

fn plugin_enabled_path(root: &std::path::Path) -> std::path::PathBuf {
    root.join("enabled.json")
}

fn read_plugin_enabled(root: &std::path::Path) -> HashMap<String, bool> {
    std::fs::read_to_string(plugin_enabled_path(root))
        .ok()
        .and_then(|text| serde_json::from_str::<HashMap<String, bool>>(&text).ok())
        .unwrap_or_default()
}

fn write_plugin_enabled(root: &std::path::Path, state: &HashMap<String, bool>) -> Result<(), String> {
    let text = serde_json::to_string_pretty(state).map_err(|e| format!("序列化插件状态失败：{e}"))?;
    std::fs::write(plugin_enabled_path(root), text).map_err(|e| format!("写插件状态失败：{e}"))
}

fn safe_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn safe_plugin_file(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && name != "."
        && name != ".."
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
    }
    Some(out)
}

fn plugin_digest(id: &str, version: &str, meta: &str, files: &[(String, String)]) -> String {
    let mut files = files.to_vec();
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = Sha256::new();
    hasher.update(id.as_bytes());
    hasher.update(b"\n");
    hasher.update(version.as_bytes());
    hasher.update(b"\n");
    hasher.update(meta.as_bytes());
    for (name, body) in files {
        hasher.update(b"\nfile ");
        hasher.update(name.as_bytes());
        hasher.update(b"\n");
        hasher.update(body.as_bytes());
    }
    hex_encode(&hasher.finalize())
}

fn content_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(&hasher.finalize())
}

fn verify_plugin_signature(digest: &str, sig_hex: &str) -> bool {
    let Some(sig_bytes) = hex_decode(sig_hex) else { return false };
    let Ok(sig) = <[u8; 64]>::try_from(sig_bytes.as_slice()) else { return false };
    PLUGIN_PUBKEYS.iter().any(|pubkey_hex| {
        let Some(pubkey) = hex_decode(pubkey_hex) else { return false };
        let Ok(pubkey) = <[u8; 32]>::try_from(pubkey.as_slice()) else { return false };
        let Ok(key) = VerifyingKey::from_bytes(&pubkey) else { return false };
        key.verify(digest.as_bytes(), &Signature::from_bytes(&sig)).is_ok()
    })
}

fn import_plugin_into(root: &std::path::Path, src: &std::path::Path) -> Result<String, String> {
    let manifest_text = std::fs::read_to_string(src.join("plugin.json"))
        .map_err(|e| format!("读取 plugin.json 失败：{e}"))?;
    let manifest: serde_json::Value = serde_json::from_str(&manifest_text)
        .map_err(|e| format!("plugin.json 不是合法 JSON：{e}"))?;
    let id = manifest
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            src.file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default()
        });
    if !safe_plugin_id(&id) {
        return Err(format!("非法的插件 id：{id}"));
    }
    let dest = root.join(&id);
    if dest.exists() {
        return Err(format!("插件 {id} 已存在；先移除旧目录再导入"));
    }
    let main_name = manifest.get("main").and_then(|v| v.as_str()).unwrap_or("main.js");
    if !safe_plugin_file(main_name) {
        return Err(format!("非法的 main：{main_name}"));
    }
    let style_name = manifest.get("style").and_then(|v| v.as_str()).unwrap_or("style.css");
    if !safe_plugin_file(style_name) {
        return Err(format!("非法的 style：{style_name}"));
    }
    let mut files: Vec<String> = vec!["plugin.json".to_string(), main_name.to_string()];
    if src.join(style_name).is_file() {
        files.push(style_name.to_string());
    }
    if let Some(items) = manifest.get("scripts").and_then(|v| v.as_array()) {
        for item in items.iter().filter_map(|v| v.as_str()) {
            if !safe_plugin_file(item) {
                return Err(format!("非法的 script：{item}"));
            }
            if !files.iter().any(|name| name == item) {
                files.push(item.to_string());
            }
        }
    }
    for name in &files {
        if !src.join(name).is_file() {
            return Err(format!("插件缺少文件：{name}"));
        }
    }
    std::fs::create_dir_all(&dest).map_err(|e| format!("创建插件目录失败：{e}"))?;
    for name in &files {
        let from = src.join(name);
        let to = dest.join(name);
        if let Err(e) = std::fs::copy(&from, &to) {
            let _ = std::fs::remove_dir_all(&dest);
            return Err(format!("复制 {name} 失败：{e}"));
        }
    }
    let mut enabled = read_plugin_enabled(root);
    enabled.insert(id.clone(), false);
    if let Err(e) = write_plugin_enabled(root, &enabled) {
        let _ = std::fs::remove_dir_all(&dest);
        return Err(e);
    }
    Ok(id)
}


fn plugin_enabled_by_id(root: &std::path::Path, id: &str) -> bool {
    let enabled = read_plugin_enabled(root);
    if let Some(value) = enabled.get(id) {
        return *value;
    }
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(root)
        .map(|rd| rd.flatten().collect())
        .unwrap_or_default();
    for entry in entries {
        let manifest = std::fs::read_to_string(entry.path().join("plugin.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
        if manifest
            .as_ref()
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_str())
            == Some(id)
        {
            return manifest
                .as_ref()
                .and_then(|v| v.get("enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
        }
    }
    false
}

pub fn subtitles_plugin_enabled() -> bool {
    plugins_root()
        .map(|root| plugin_enabled_by_id(&root, "subtitles"))
        .unwrap_or(false)
}

#[tauri::command]
pub fn plugin_list() -> Result<Vec<serde_json::Value>, String> {
    let root = plugins_root()?;
    let enabled_map = read_plugin_enabled(&root);
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(&root)
        .map(|rd| rd.flatten().collect())
        .unwrap_or_default();
    let mut out = Vec::new();
    for entry in entries {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        out.push(plugin_view(&dir_name, &dir, &enabled_map));
    }
    out.sort_by(|a, b| {
        a.get("name").and_then(|v| v.as_str()).unwrap_or("")
            .to_lowercase()
            .cmp(&b.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase())
    });
    Ok(out)
}

fn plugin_view(dir_name: &str, dir: &std::path::Path, enabled_map: &HashMap<String, bool>) -> serde_json::Value {
        let manifest_path = dir.join("plugin.json");
        let mut error = String::new();
        let manifest: serde_json::Value = if manifest_path.exists() {
            match std::fs::read_to_string(&manifest_path)
                .map_err(|e| e.to_string())
                .and_then(|text| serde_json::from_str(&text).map_err(|e| e.to_string()))
            {
                Ok(value) => value,
                Err(e) => {
                    error = format!("plugin.json 解析失败：{e}");
                    serde_json::json!({})
                }
            }
        } else {
            error = "缺少 plugin.json".to_string();
            serde_json::json!({})
        };
        let id = manifest
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|v| safe_plugin_id(v))
            .unwrap_or(dir_name)
            .to_string();
        if !safe_plugin_id(&id) {
            return serde_json::json!({
                "id": dir_name.to_string(),
                "name": dir_name,
                "version": "",
                "description": "",
                "author": "",
                "enabled": false,
                "dir": dir.to_string_lossy(),
                "error": "插件 id 只能包含字母、数字、- 和 _",
            });
        }
        let enabled = enabled_map
            .get(&id)
            .copied()
            .unwrap_or_else(|| manifest.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false));
        let main_name = manifest.get("main").and_then(|v| v.as_str()).unwrap_or("main.js");
        let css_name = manifest.get("style").and_then(|v| v.as_str()).unwrap_or("style.css");
        let script_names: Vec<String> = manifest
            .get("scripts")
            .and_then(|v| v.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(|v| v.to_string())
                    .collect()
            })
            .unwrap_or_default();
        let mut js = String::new();
        let mut css = String::new();
        if !safe_plugin_file(main_name)
            || !safe_plugin_file(css_name)
            || script_names.iter().any(|name| !safe_plugin_file(name))
        {
            if error.is_empty() {
                error = "main/style/scripts 只能是插件目录内的文件名".to_string();
            }
        } else if enabled {
            for name in script_names.iter().filter(|name| name.as_str() != main_name) {
                match std::fs::read_to_string(dir.join(name)) {
                    Ok(text) => {
                        js.push_str(&text);
                        js.push_str("\n;\n");
                    }
                    Err(e) => {
                        if error.is_empty() {
                            error = format!("读取 {name} 失败：{e}");
                        }
                    }
                }
            }
            match std::fs::read_to_string(dir.join(main_name)) {
                Ok(text) => {
                    js.push_str(&text);
                }
                Err(e) => {
                    if error.is_empty() {
                        error = format!("读取 {main_name} 失败：{e}");
                    }
                }
            }
            if dir.join(css_name).exists() {
                css = std::fs::read_to_string(dir.join(css_name)).unwrap_or_default();
            }
        }
        // 部署内置插件时会落一个 .builtin 标记：这些随应用一起分发，不需要逐个授权。
        let builtin = dir.join(".builtin").exists();
        let version = manifest.get("version").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let mut digest_files: Vec<(String, String)> = Vec::new();
        if safe_plugin_file(main_name)
            && safe_plugin_file(css_name)
            && script_names.iter().all(|name| safe_plugin_file(name))
        {
            let names: Vec<&str> = script_names
                .iter()
                .map(|name| name.as_str())
                .chain(std::iter::once(main_name))
                .chain(std::iter::once(css_name))
                .collect();
            for name in names {
                if let Ok(text) = std::fs::read_to_string(dir.join(name)) {
                    digest_files.push((name.to_string(), text));
                }
            }
        }
        let permissions = manifest.get("permissions").map(|value| match value.as_array() {
            Some(items) => serde_json::Value::Array(
                items
                    .iter()
                    .filter_map(|item| item.as_str())
                    .filter(|item| !item.trim().is_empty())
                    .map(|item| serde_json::Value::String(item.trim().to_string()))
                    .collect(),
            ),
            None => serde_json::json!([]),
        });
        let digest_meta = serde_json::json!({
            "main": main_name,
            "style": css_name,
            "scripts": script_names.clone(),
            "requires": manifest.get("requires").cloned().unwrap_or_else(|| serde_json::json!([])),
            "permissions": permissions.clone().unwrap_or_else(|| serde_json::json!([])),
            "apiVersion": manifest.get("apiVersion").cloned().unwrap_or(serde_json::Value::Null),
        })
        .to_string();
        let digest = plugin_digest(&id, &version, &digest_meta, &digest_files);
        let signature = manifest.get("signature").and_then(|v| v.as_str()).unwrap_or("").trim();
        let signature_status = if signature.is_empty() {
            "absent"
        } else if verify_plugin_signature(&digest, signature) {
            "ok"
        } else {
            "bad"
        };
        let content_hash = content_sha256(digest.as_bytes());
        serde_json::json!({
            "id": id,
            "builtin": builtin,
            "name": manifest.get("name").and_then(|v| v.as_str()).unwrap_or(dir_name),
            "version": version,
            "description": manifest.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "author": manifest.get("author").and_then(|v| v.as_str()).unwrap_or(""),
            "enabled": enabled,
            "apiVersion": manifest.get("apiVersion").cloned().unwrap_or(serde_json::Value::Null),
            "requires": manifest.get("requires").cloned().unwrap_or_else(|| serde_json::json!([])),
            "contributions": manifest.get("contributions").cloned().unwrap_or_else(|| serde_json::json!({})),
            "scripts": script_names,
            "dir": dir.to_string_lossy(),
            "main": main_name,
            "style": css_name,
            "js": js,
            "css": css,
            "error": error,
            "signature": signature_status,
            "hash": content_hash,
            "permissions": permissions,
        })
}

#[tauri::command]
pub fn plugin_set_enabled(app: tauri::AppHandle, id: String, enabled: bool) -> Result<(), String> {
    if !safe_plugin_id(&id) {
        return Err(format!("非法的插件 id：{id}"));
    }
    let root = plugins_root()?;
    if !root.join(&id).is_dir() {
        let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(&root)
            .map(|rd| rd.flatten().collect())
            .unwrap_or_default();
        let found = entries.iter().any(|entry| {
            std::fs::read_to_string(entry.path().join("plugin.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .and_then(|value| value.get("id").and_then(|v| v.as_str()).map(|v| v == id))
                .unwrap_or(false)
        });
        if !found {
            return Err(format!("插件不存在：{id}"));
        }
    }
    let mut state = read_plugin_enabled(&root);
    state.insert(id.clone(), enabled);
    write_plugin_enabled(&root, &state)?;
    if id == "subtitles" && !enabled {
        let app_state = app.state::<AppState>();
        let session = app_state
            .captions
            .lock()
            .map_err(|_| "锁失败".to_string())?
            .take();
        if let Some(mut session) = session {
            session.stop();
            if let Some(window) = app.get_webview_window("captions") {
                let _ = window.close();
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn plugin_import(path: String) -> Result<String, String> {
    let src = std::path::PathBuf::from(path.trim());
    import_plugin_into(&plugins_root()?, &src)
}

#[tauri::command]
pub fn plugin_open_dir() -> Result<(), String> {
    let root = plugins_root()?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&root)
            .spawn()
            .map_err(|e| format!("打开插件目录失败：{e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = root;
        Err("打开插件目录只在桌面版可用".to_string())
    }
}

#[tauri::command]
pub fn plugin_example() -> Result<String, String> {
    let root = plugins_root()?;
    let dir = root.join("hello-world");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建插件目录失败：{e}"))?;
    if dir.join("plugin.json").exists() {
        return Ok(dir.to_string_lossy().to_string());
    }
    let manifest = serde_json::json!({
        "id": "hello-world",
        "name": "Hello World",
        "version": "0.1.0",
        "description": "插件接口示例：注册一个页面、监听播放事件。",
        "author": "you",
        "enabled": true,
        "main": "main.js",
        "style": "style.css"
    });
    std::fs::write(
        dir.join("plugin.json"),
        serde_json::to_string_pretty(&manifest).unwrap_or_default(),
    )
    .map_err(|e| format!("写 plugin.json 失败：{e}"))?;
    let main = r#"// 每个插件只需调用一次 MyTPlugins.register。
MyTPlugins.register('hello-world', {
  setup(api) {
    api.page('hello', {
      title: '插件示例',
      render(el) {
        el.innerHTML = '<div class="hello-card">'
          + '<h3>Hello, plugin!</h3>'
          + '<p>这个页面、样式和下面的按钮都来自插件目录里的 hello-world。</p>'
          + '<button class="btn primary" id="hello-toast">点我弹一条消息</button>'
          + '</div>';
        el.querySelector('#hello-toast').onclick = () => api.toast('插件按钮被点了。');
      },
    });

    api.on('player:play', p => {
      console.log('[hello-world] play', p.title, p.time);
    });
  },
});
"#;
    std::fs::write(dir.join("main.js"), main).map_err(|e| format!("写 main.js 失败：{e}"))?;
    std::fs::write(
        dir.join("style.css"),
        ".hello-card{padding:18px 20px;border:1px solid var(--line);border-radius:12px;background:var(--panel2)}\n\
.hello-card h3{margin:0 0 8px;font:600 16px/1.4 var(--sans);color:var(--bright)}\n\
.hello-card p{margin:0 0 14px;font:12.5px/1.7 var(--sans);color:var(--muted)}\n",
    )
    .map_err(|e| format!("写 style.css 失败：{e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir()
            .join(format!("myt-plugin-test-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn put(dir: &std::path::Path, name: &str, body: &str) {
        std::fs::write(dir.join(name), body).expect("写测试文件");
    }

    fn view(name: &str, manifest: &str, enabled: bool) -> serde_json::Value {
        let dir = tmp(name);
        put(&dir, "plugin.json", manifest);
        let mut map = HashMap::new();
        map.insert("demo".to_string(), enabled);
        let value = plugin_view("demo", &dir, &map);
        let _ = std::fs::remove_dir_all(&dir);
        value
    }

    fn str_field(v: &serde_json::Value, key: &str) -> String {
        v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
    }

    #[test]
    fn manifest_parse_error_is_reported() {
        let v = view("bad-json", "{ not json", false);
        assert!(str_field(&v, "error").contains("plugin.json 解析失败"), "{v}");
    }

    #[test]
    fn missing_manifest_is_reported() {
        let dir = tmp("no-manifest");
        let value = plugin_view("demo", &dir, &HashMap::new());
        assert_eq!(str_field(&value, "error"), "缺少 plugin.json");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unsafe_dir_name_is_rejected() {
        let dir = tmp("unsafe-name");
        let value = plugin_view("bad id", &dir, &HashMap::new());
        assert!(str_field(&value, "error").contains("插件 id 只能包含"), "{value}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_traversal_in_main_is_rejected() {
        let v = view("traversal", r#"{"id":"demo","main":"../evil.js"}"#, false);
        assert!(str_field(&v, "error").contains("只能是插件目录内的文件名"), "{v}");
        assert_eq!(str_field(&v, "js"), "");
    }

    #[test]
    fn enabled_plugin_concatenates_scripts_then_main() {
        let v = view(
            "concat",
            r#"{"id":"demo","name":"演示","scripts":["a.js","b.js"],"main":"main.js","style":"style.css"}"#,
            true,
        );
        assert_eq!(str_field(&v, "id"), "demo");
        assert_eq!(str_field(&v, "name"), "演示");
        assert!(str_field(&v, "error").contains("读取 a.js 失败") || str_field(&v, "error").contains("读取 main.js 失败"),
            "缺脚本文件时应报读取失败：{v}");
    }

    #[test]
    fn enabled_plugin_with_files_loads_js_and_css() {
        let dir = tmp("with-files");
        put(&dir, "plugin.json", r#"{"id":"demo","scripts":["a.js"],"main":"main.js","style":"style.css","enabled":true}"#);
        put(&dir, "a.js", "const helper = 1;");
        put(&dir, "main.js", "MyTPlugins.register('demo', {});");
        put(&dir, "style.css", ".demo{color:red}");
        let mut map = HashMap::new();
        map.insert("demo".to_string(), true);
        let v = plugin_view("demo", &dir, &map);
        let js = str_field(&v, "js");
        assert_eq!(js, "const helper = 1;\n;\nMyTPlugins.register('demo', {});");
        assert_eq!(str_field(&v, "css"), ".demo{color:red}");
        assert_eq!(str_field(&v, "error"), "");
        assert_eq!(v.get("enabled").and_then(|x| x.as_bool()), Some(true));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enabled_map_overrides_manifest_default() {
        let dir = tmp("override");
        put(&dir, "plugin.json", r#"{"id":"demo","enabled":true}"#);
        put(&dir, "main.js", "// noop");
        let mut map = HashMap::new();
        map.insert("demo".to_string(), false);
        let v = plugin_view("demo", &dir, &map);
        assert_eq!(v.get("enabled").and_then(|x| x.as_bool()), Some(false));
        assert_eq!(str_field(&v, "js"), "", "停用插件不该读入口脚本");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plugin_view_marks_nothing_builtin() {
        for id in ["subtitles", "study"] {
            let dir = tmp(&format!("builtin-{id}"));
            put(&dir, "plugin.json", &format!(r#"{{"id":"{id}"}}"#));
            let v = plugin_view(id, &dir, &HashMap::new());
            assert_eq!(v.get("builtin").and_then(|x| x.as_bool()), Some(false), "{id}");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn import_copies_only_declared_files_and_disables() {
        let root = tmp("import-root");
        let src = tmp("import-src");
        put(
            &src,
            "plugin.json",
            r#"{"id":"demo","main":"entry.js","style":"theme.css","scripts":["a.js"]}"#,
        );
        put(&src, "entry.js", "// main");
        put(&src, "a.js", "// script");
        put(&src, "theme.css", "body{}");
        put(&src, "secret.txt", "do not copy");
        let id = import_plugin_into(&root, &src).expect("导入");
        assert_eq!(id, "demo");
        assert!(root.join("demo/entry.js").is_file());
        assert!(root.join("demo/a.js").is_file());
        assert!(root.join("demo/theme.css").is_file());
        assert!(!root.join("demo/secret.txt").exists(), "只复制清单声明的文件");
        let enabled = read_plugin_enabled(&root);
        assert_eq!(enabled.get("demo"), Some(&false), "导入后默认停用");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn import_refuses_existing_or_unsafe_plugins() {
        let root = tmp("import-dup-root");
        let src = tmp("import-dup-src");
        put(&src, "plugin.json", r#"{"id":"demo","main":"main.js"}"#);
        put(&src, "main.js", "// main");
        import_plugin_into(&root, &src).expect("首次导入");
        assert!(import_plugin_into(&root, &src).is_err(), "重复导入应报错");
        put(&src, "plugin.json", r#"{"id":"../escape","main":"main.js"}"#);
        assert!(import_plugin_into(&root, &src).is_err(), "非法 id 应报错");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }

    const DEMO_META: &str =
        r#"{"apiVersion":null,"main":"main.js","permissions":[],"requires":[],"scripts":[],"style":"style.css"}"#;

    #[test]
    fn digest_covers_content_and_version() {
        let files = vec![("main.js".to_string(), "console.log(1)\n".to_string())];
        let digest = plugin_digest("demo", "1.0", DEMO_META, &files);
        assert_eq!(digest, "37b8348b68714e2d84a60d4e565a78be71be360efe50b1d1d3120eeff93d49f1");
        let edited = vec![("main.js".to_string(), "console.log(2)\n".to_string())];
        assert_ne!(plugin_digest("demo", "1.0", DEMO_META, &edited), digest);
        assert_ne!(plugin_digest("demo", "1.1", DEMO_META, &files), digest);
        assert_ne!(plugin_digest("other", "1.0", DEMO_META, &files), digest);
        let other_meta = DEMO_META.replace(r#""requires":[]"#, r#""requires":["subtitles"]"#);
        assert_ne!(plugin_digest("demo", "1.0", &other_meta, &files), digest, "requires 变更必须改变摘要");
    }

    #[test]
    fn digest_covers_manifest_fields() {
        let meta = r#"{"apiVersion":"2.0","main":"main.js","permissions":["net","player"],"requires":["subtitles"],"scripts":[],"style":"style.css"}"#;
        let files = vec![("main.js".to_string(), "console.log(1)\n".to_string())];
        assert_eq!(
            plugin_digest("demo", "1.0", meta, &files),
            "d7a9774cb05c711a8d8eb1b260028ed667f3c59431542bc68bd43bab198ec29a"
        );
    }

    #[test]
    fn signature_verifies_only_matching_digest() {
        let files = vec![("main.js".to_string(), "console.log(1)\n".to_string())];
        let digest = plugin_digest("demo", "1.0", DEMO_META, &files);
        let sig = "8a84a47339f84c75f3683ccf797fbc8c5ace67a35b747f3243e76d5d194a42f2\
9d947d49edf006a05ff087cbbd021d0c1dd397c3b374d758195a05652d335c01";
        assert!(verify_plugin_signature(&digest, sig), "同一份摘要应通过");
        let tampered = plugin_digest("demo", "1.0", DEMO_META, &vec![("main.js".to_string(), "x\n".to_string())]);
        assert!(!verify_plugin_signature(&tampered, sig), "内容变了签名必须失效");
        assert!(!verify_plugin_signature(&digest, &sig[..126]), "截断的签名不算合法");
    }

    #[test]
    fn second_rotation_key_is_accepted() {
        let digest = "f7ab0c366b9eceb7c56c1b08c6430baf194eabd884f51ac158167f17e4a248e3";
        let sig = "31f8f4d87bbba532a5b58989beb879904222cb2706fcc95bab6a1faace843e7b\
c9a46615cfa862d9b59eeadb11b3885507e4b2ffd16576e60488e7e6bccdf30b";
        assert!(verify_plugin_signature(digest, sig), "第二把公钥签的签名应通过");
        let other = "00".repeat(64);
        assert!(!verify_plugin_signature(digest, &other), "不在公钥列表里的签名必须拒绝");
    }

    #[test]
    fn view_marks_bad_signature() {
        let dir = tmp("sig-bad");
        put(
            &dir,
            "plugin.json",
            r#"{"id":"demo","version":"1.0","signature":"00ff"}"#,
        );
        put(&dir, "main.js", "// noop");
        let mut map = HashMap::new();
        map.insert("demo".to_string(), true);
        let v = plugin_view("demo", &dir, &map);
        assert_eq!(str_field(&v, "signature"), "bad");
        assert!(!str_field(&v, "hash").is_empty(), "指纹要回传给前端做授权钉扎");
        let _ = std::fs::remove_dir_all(&dir);

        let dir = tmp("sig-absent");
        put(&dir, "plugin.json", r#"{"id":"demo","version":"1.0"}"#);
        put(&dir, "main.js", "// noop");
        let v = plugin_view("demo", &dir, &HashMap::new());
        assert_eq!(str_field(&v, "signature"), "absent");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn view_exposes_declared_permissions() {
        let dir = tmp("perms");
        put(&dir, "plugin.json", r#"{"id":"demo","permissions":["net","player"]}"#);
        put(&dir, "main.js", "// noop");
        let v = plugin_view("demo", &dir, &HashMap::new());
        let perms = v.get("permissions").and_then(|x| x.as_array()).expect("声明了就要回传数组");
        assert_eq!(perms.len(), 2);
        assert!(perms.iter().any(|p| p.as_str() == Some("net")));
        let _ = std::fs::remove_dir_all(&dir);

        let dir = tmp("perms-none");
        put(&dir, "plugin.json", r#"{"id":"demo"}"#);
        put(&dir, "main.js", "// noop");
        let v = plugin_view("demo", &dir, &HashMap::new());
        assert!(v.get("permissions").map(|x| x.is_null()).unwrap_or(false), "没声明要回传 null，前端按老行为处理");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn view_exposes_v2_manifest_fields() {
        let dir = tmp("v2-fields");
        put(&dir, "plugin.json", r#"{"id":"demo","apiVersion":"2.1","contributions":{"pages":[{"id":"home"}]}}"#);
        put(&dir, "main.js", "// noop");
        let v = plugin_view("demo", &dir, &HashMap::new());
        assert_eq!(str_field(&v, "apiVersion"), "2.1");
        assert_eq!(
            v.get("contributions").and_then(|x| x.get("pages")).and_then(|x| x.as_array()).map(|x| x.len()),
            Some(1),
            "贡献点要透传给前端：{v}"
        );
        let _ = std::fs::remove_dir_all(&dir);

        let dir = tmp("v2-fields-missing");
        put(&dir, "plugin.json", r#"{"id":"demo"}"#);
        put(&dir, "main.js", "// noop");
        let v = plugin_view("demo", &dir, &HashMap::new());
        assert!(v.get("apiVersion").map(|x| x.is_null()).unwrap_or(false), "旧清单 apiVersion 应为 null");
        assert!(v.get("contributions").map(|x| x.is_object()).unwrap_or(false), "旧清单 contributions 应为空对象");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
