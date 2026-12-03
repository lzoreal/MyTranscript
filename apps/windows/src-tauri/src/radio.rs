// 电台「台上在播」：ICY 元数据里的 StreamTitle。
//
// 直播流不是普通文件，只能开一条连接、读够 metaint 字节，再看后面那串
// 「长度字节 × 16」的元数据块。浏览器读不到 ICY 头（拿不到 icy-metaint，
// 也改不了 Icy-MetaData 请求头），所以这一小段必须在 Rust 侧做。
//
// 只在用户点开/停留在电台播放时才调；一次最多 10 秒，拿不到就如实返回
// ok=false，由前端把「在播」那一行收掉，不影响播放。

use std::time::Duration;

use serde_json::{json, Value};

const USER_AGENT: &str = "MyTranscript/1.0 (radio metadata)";
const META_WAIT: Duration = Duration::from_secs(10);

#[tauri::command]
pub async fn radio_icy_now(url: String) -> Result<Value, String> {
    let u = url.trim().to_string();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Ok(json!({ "ok": false, "reason": "bad-url" }));
    }
    let client = reqwest::Client::builder()
        .timeout(META_WAIT)
        .connect_timeout(Duration::from_secs(6))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(&u)
        .header("Icy-MetaData", "1")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Ok(json!({ "ok": false, "reason": format!("http {}", resp.status().as_u16()) }));
    }
    let header = |name: &str| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let name = header("icy-name");
    let metaint = match header("icy-metaint").parse::<usize>() {
        Ok(n) if n > 0 && n <= 256 * 1024 => n,
        _ => return Ok(json!({ "ok": false, "reason": "no-icy", "name": name })),
    };

    let mut resp = resp;
    let mut buf: Vec<u8> = Vec::with_capacity(metaint + 4096);
    let deadline = tokio::time::Instant::now() + META_WAIT;
    while buf.len() <= metaint && tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_secs(4), resp.chunk()).await {
            Ok(Ok(Some(chunk))) => buf.extend_from_slice(&chunk),
            Ok(Ok(None)) => break,
            Ok(Err(e)) => return Ok(json!({ "ok": false, "reason": e.to_string(), "name": name })),
            Err(_) => break,
        }
    }
    if buf.len() <= metaint {
        return Ok(json!({ "ok": false, "reason": "short-read", "name": name }));
    }

    let block = buf[metaint] as usize * 16;
    if block == 0 {
        return Ok(json!({ "ok": true, "title": "", "name": name }));
    }
    let want = metaint + 1 + block;
    while buf.len() < want && tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_secs(4), resp.chunk()).await {
            Ok(Ok(Some(chunk))) => buf.extend_from_slice(&chunk),
            Ok(Ok(None)) => break,
            Ok(Err(_)) => break,
            Err(_) => break,
        }
    }
    let end = want.min(buf.len());
    let title = parse_stream_title(&buf[metaint + 1..end]);
    Ok(json!({ "ok": true, "title": title, "name": name }))
}

/// 从元数据块里取 `StreamTitle='…';`；顺带处理 `StreamUrl` 之类的尾巴。
fn parse_stream_title(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let Some(start) = text.find("StreamTitle='") else {
        return String::new();
    };
    let rest = &text[start + "StreamTitle='".len()..];
    let Some(end) = rest.find("';") else {
        return String::new();
    };
    rest[..end].trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::parse_stream_title;

    #[test]
    fn reads_stream_title() {
        let raw = b"StreamTitle='Daft Punk - Get Lucky';StreamUrl='';";
        assert_eq!(parse_stream_title(raw), "Daft Punk - Get Lucky");
    }

    #[test]
    fn empty_and_garbage_are_empty() {
        assert_eq!(parse_stream_title(b""), "");
        assert_eq!(parse_stream_title(b"\0\0\0\0"), "");
        assert_eq!(parse_stream_title(b"StreamTitle='';"), "");
    }
}
