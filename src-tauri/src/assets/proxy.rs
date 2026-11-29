//! Low-bitrate copies of long pictures, for a preview that keeps up.
//!
//! A proxy is derived data: it lives beside the project's scratch, is named
//! after the asset's digest, and is never read by an export. Replacing the
//! file changes the digest, so the old proxy stops matching and a new one is
//! made; nothing has to be invalidated by hand.

use crate::assets::new_tmp_path;
use crate::domain::ResourceEntry;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyResult {
    pub made: bool,
    pub path: String,
}

/// Where a proxy for this exact file lives.
pub fn proxy_path(root: &Path, entry: &ResourceEntry) -> PathBuf {
    let digest = entry
        .sha256
        .as_deref()
        .filter(|digest| !digest.is_empty())
        .unwrap_or("unhashed");
    root.join("derived").join("proxies").join(format!(
        "{}-{}.mp4",
        entry.id,
        &digest[..digest.len().min(16)]
    ))
}

/// Makes the proxy when the exact file has none yet.
pub async fn make(
    program: &Path,
    root: &Path,
    entry: &ResourceEntry,
    source: &Path,
) -> Result<ProxyResult, String> {
    if !entry
        .mime
        .as_deref()
        .is_some_and(|mime| mime.starts_with("video/"))
    {
        return Err("Only a film can have a proxy".into());
    }
    if !source.is_file() {
        return Err("The film is not in the project".into());
    }
    let target = proxy_path(root, entry);
    if target.is_file() {
        return Ok(ProxyResult {
            made: false,
            path: target.to_string_lossy().into_owned(),
        });
    }
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("The proxy folder could not be made: {error}"))?;
    }
    let mut temp = new_tmp_path(root).map_err(|error| error.to_string())?;
    temp.set_extension("mp4");
    let output = tokio::time::timeout(
        Duration::from_secs(60 * 30),
        Command::new(program)
            .args(["-hide_banner", "-nostats", "-loglevel", "error", "-y", "-i"])
            .arg(source)
            .args([
                "-vf",
                "scale=-2:min(720\\,ih)",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "26",
                "-an",
                "-movflags",
                "+faststart",
            ])
            .arg(&temp)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .output(),
    )
    .await
    .map_err(|_| "Making the proxy ran past its time".to_string())?
    .map_err(|error| format!("The proxy could not be made: {error}"))?;
    if !output.status.success() {
        let _ = tokio::fs::remove_file(&temp).await;
        let last = String::from_utf8_lossy(&output.stderr)
            .lines()
            .last()
            .unwrap_or("the renderer said nothing")
            .to_string();
        return Err(last);
    }
    tokio::fs::rename(&temp, &target)
        .await
        .map_err(|error| format!("The proxy could not be placed: {error}"))?;
    Ok(ProxyResult {
        made: true,
        path: target.to_string_lossy().into_owned(),
    })
}
