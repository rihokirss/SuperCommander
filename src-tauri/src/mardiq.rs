use super::{blocking, editor_connection, AppState, Location, Reply};
use anyhow::{bail, ensure, Context, Result};
use base64::Engine;
use commander_core::{editor, filesystem::Sources, rename::parent};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
};
use tauri::State;

fn executable() -> Result<PathBuf> {
    let sibling = std::env::current_exe()?.with_file_name("mardiq.exe");
    if sibling.is_file() {
        return Ok(sibling);
    }
    #[cfg(windows)]
    if let Ok(dir) = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Mardiq")
        .and_then(|key| key.get_string("InstallLocation"))
    {
        let path = PathBuf::from(dir).join("mardiq.exe");
        if path.is_absolute() && path.is_file() {
            return Ok(path);
        }
    }
    let installed = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default())
        .join("Programs")
        .join("Mardiq")
        .join("mardiq.exe");
    ensure!(
        installed.is_absolute() && installed.is_file(),
        "Mardiq is not installed"
    );
    Ok(installed)
}

#[tauri::command]
pub(super) async fn launch_mardiq(
    state: State<'_, AppState>,
    location: Location,
    edit: bool,
    line: usize,
    column: usize,
    connection: Option<String>,
) -> Reply<()> {
    let sources = state.sources.clone();
    blocking(move || run(&sources, location, edit, line, column, connection)).await
}

fn run(
    sources: &Sources,
    loc: Location,
    edit: bool,
    line: usize,
    column: usize,
    connection: Option<String>,
) -> Result<()> {
    let path = &loc.path;
    let title = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let ext = title.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    ensure!(
        matches!(ext.as_str(), "md" | "markdown"),
        "Expected Markdown"
    );
    let fs = sources.get(&loc.source)?;
    if connection.is_some() {
        editor_connection(fs.as_ref(), connection.as_deref())?;
    }
    let doc = editor::read(fs.as_ref(), path)?;
    let writable = fs.writable() && !loc.source.starts_with("zip:");
    let mut child = Command::new(executable()?)
        .args([
            "--stdio",
            if edit && writable { "--edit" } else { "--view" },
            "--line",
            &line.max(1).to_string(),
            "--column",
            &column.max(1).to_string(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let result = (|| -> Result<()> {
        let mut out = child.stdin.take().context("Missing pipe")?;
        let mut input = BufReader::new(child.stdout.take().context("Missing pipe")?);
        let mut revision = doc.revision.clone();
        let mut opened = false;
        loop {
            let mut message = String::new();
            if input.by_ref().take(32 << 20).read_line(&mut message)? == 0 {
                break;
            }
            ensure!(message.ends_with('\n'), "Invalid Mardiq message");
            let req: Value = serde_json::from_str(&message)?;
            let response = (|| -> Result<Value> {
                match req["op"].as_str() {
                    Some("open") if !opened && req["version"] == 1 => {
                        opened = true;
                        Ok(json!({"version":1,"id":format!("{}:{}",loc.source,path),"title":title,"text":doc.text,"writable":writable,"revision":revision}))
                    }
                    Some("save") if opened && writable => {
                        let current = sources.get(&loc.source)?;
                        editor_connection(current.as_ref(),doc.connection.as_deref())?;
                        ensure!(req["revision"].as_str() == Some(&revision), "Document revision changed");
                        let text=req["text"].as_str().context("Missing text")?;
                        let saved=editor::save(current.as_ref(),path,text,&revision)?;
                        revision=saved.revision;
                        Ok(json!({"revision":revision}))
                    }
                    Some("asset") if opened => {
                        let current=sources.get(&loc.source)?;
                        editor_connection(current.as_ref(),doc.connection.as_deref())?;
                        let name=req["path"].as_str().context("Missing asset path")?;
                        ensure!(!name.starts_with(['/', '\\']) && !name.contains([':', '\0']), "Expected relative image path");
                        let mut asset=parent(path);
                        for part in name.split(['/', '\\']) {
                            match part {"" | "." => {}, ".." => asset=parent(&asset), _ => asset=current.join(&asset,part)}
                        }
                        let mut bytes=Vec::new();
                        current.reader(&asset)?.take((32<<20)+1).read_to_end(&mut bytes)?;
                        ensure!(bytes.len()<=32<<20, "Image exceeds 32 MiB");
                        Ok(json!({"bytes":base64::engine::general_purpose::STANDARD.encode(bytes)}))
                    }
                    _ => bail!("Unsupported Mardiq operation")
                }
            })().unwrap_or_else(|e|json!({"error":e.to_string()}));
            serde_json::to_writer(&mut out, &response)?;
            out.write_all(b"\n")?;
            out.flush()?;
        }
        ensure!(opened, "Mardiq did not open the document");
        Ok(())
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    result?;
    ensure!(status.success(), "Mardiq closed unexpectedly");
    Ok(())
}
