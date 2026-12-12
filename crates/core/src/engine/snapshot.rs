//! Disk-backed source versions captured when a job is accepted, before it waits.
use super::{check_cancelled, ContextJob};
use crate::{filesystem::FileSystem, properties, Entry};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    sync::atomic::AtomicBool,
    time::Instant,
};

#[derive(Serialize, Deserialize)]
pub(super) struct Node {
    pub entry: Entry,
    canonical: Option<String>,
    revision: String,
    fingerprint: Option<(String, String)>,
    pub digest: Option<String>,
    server_tree: bool,
    children: Option<String>,
    regular: bool,
    portable: String,
}
fn children(entries: &[Entry]) -> String {
    let mut names: Vec<_> = entries
        .iter()
        .map(|e| (&e.name, e.is_dir, e.is_symlink))
        .collect();
    names.sort();
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&names).expect("serializable names"));
    hex(&hash.finalize())
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn list(fs: &dyn FileSystem, path: &str, cancel: &AtomicBool) -> Result<Vec<Entry>> {
    let stop = AtomicBool::new(false);
    let mut entries = Vec::new();
    let mut failure = None;
    fs.visit_entries(path, &stop, &mut |entry| {
        if let Err(error) = check_cancelled(cancel).and_then(|_| entry.map(|e| entries.push(e))) {
            failure = Some(error);
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    })?;
    if let Some(error) = failure {
        return Err(error);
    }
    Ok(entries)
}
impl Node {
    pub fn server_tree_path(&self) -> Option<&str> {
        self.canonical.as_deref().filter(|_| self.server_tree)
    }

    pub fn validate(&self, fs: &dyn FileSystem, ctx: &ContextJob, contents: bool) -> Result<()> {
        ctx.check()?;
        let path = &self.entry.path;
        let fingerprint = fs.fingerprint(path)?;
        let fingerprint_matches = match (&self.fingerprint, &fingerprint) {
            (Some((identity, version)), Some((current, current_version))) => {
                identity == current && (self.entry.is_dir || version == current_version)
            }
            (None, None) => true,
            _ => false,
        };
        if !fingerprint_matches
            || !self.entry.is_dir
                && !self.entry.is_symlink
                && fs.regular_file(path)? != self.regular
            || properties::get(fs, path)?.revision != self.revision
            || self
                .canonical
                .as_ref()
                .is_some_and(|expected| fs.canonical_path(path).ok().as_ref() != Some(expected))
        {
            bail!("Source changed after queuing; start the operation again: {path}");
        }
        if contents {
            if let Some(expected) = &self.digest {
                let mut bytes = 0;
                ctx.checking(path, 0, self.entry.size);
                if &crate::comparison::hash(fs, path, &ctx.control.cancel, |n| {
                    bytes += n;
                    ctx.checking(path, bytes, self.entry.size);
                })? != expected
                {
                    bail!("Source contents changed after queuing: {path}");
                }
            }
            if let Some(expected) = &self.children {
                if &children(&list(fs, path, &ctx.control.cancel)?) != expected {
                    bail!("Source folder changed after queuing: {path}");
                }
            }
        }
        Ok(())
    }
    pub fn same_object(&self, fs: &dyn FileSystem, path: &str) -> Result<bool> {
        Ok(match (&self.fingerprint, fs.fingerprint(path)?) {
            (Some((id, _)), Some((current, _))) => id == &current,
            (None, None) => true,
            _ => false,
        })
    }
    pub fn validate_claim(
        &self,
        fs: &dyn FileSystem,
        path: &str,
        cancel: &AtomicBool,
        contents: bool,
    ) -> Result<()> {
        check_cancelled(cancel)?;
        if !self.same_object(fs, path)?
            || crate::recovery::metadata_signature(fs.properties(path)?)? != self.portable
            || !self.entry.is_dir
                && !self.entry.is_symlink
                && fs.regular_file(path)? != self.regular
        {
            bail!(
                "Claimed source changed; remaining data preserved: {}",
                self.entry.path
            );
        }
        if let Some(expected) = &self.children {
            if children(&list(fs, path, cancel)?) != *expected {
                bail!(
                    "Claimed folder contents changed; remaining data preserved: {}",
                    self.entry.path
                );
            }
        }
        if contents {
            if let Some(expected) = &self.digest {
                if crate::comparison::hash(fs, path, cancel, |_| {})? != *expected {
                    bail!(
                        "Claimed source contents changed; remaining data preserved: {}",
                        self.entry.path
                    );
                }
            }
        }
        Ok(())
    }
}
pub(super) type Destination = (String, String, Option<String>);
pub(super) struct Snapshot {
    pub input: BufReader<File>,
    pub roots: Vec<u64>,
    pub total: u64,
    pub destination: Option<Destination>,
}
impl Snapshot {
    pub fn capture(fs: &dyn FileSystem, paths: &[String], ctx: &mut ContextJob) -> Result<Self> {
        Self::capture_bound(fs, paths, ctx, None, false)
    }
    pub fn capture_bound(
        fs: &dyn FileSystem,
        paths: &[String],
        ctx: &mut ContextJob,
        bindings: Option<&[crate::clipboard::Binding]>,
        allow_server_tree: bool,
    ) -> Result<Self> {
        if bindings.is_some_and(|bindings| bindings.len() != paths.len()) {
            bail!("Invalid clipboard source bindings");
        }
        let mut output = BufWriter::new(tempfile::tempfile()?);
        let mut roots = Vec::new();
        let mut last = Instant::now();
        let mut server_tree_support = None;
        for (index, path) in paths.iter().enumerate() {
            ctx.check()?;
            roots.push(output.stream_position()?);
            capture(
                fs,
                path,
                &mut output,
                ctx,
                &mut last,
                CaptureScope {
                    depth: 0,
                    binding: bindings.and_then(|bindings| bindings.get(index)),
                    server_tree_support: allow_server_tree.then_some(&mut server_tree_support),
                },
            )?;
        }
        output.flush()?;
        let file = output.into_inner()?;
        Ok(Self {
            input: BufReader::new(file),
            roots,
            total: ctx.event.total,
            destination: None,
        })
    }
    pub fn ensure_transferable(&mut self) -> Result<()> {
        self.input.seek(SeekFrom::Start(0))?;
        let mut line = String::new();
        loop {
            line.clear();
            if self.input.read_line(&mut line)? == 0 {
                break;
            }
            if let Some(node) = serde_json::from_str::<Option<Node>>(&line)? {
                if node.entry.is_symlink || !node.entry.is_dir && !node.regular {
                    bail!(
                        "Symbolic links and special files cannot be copied: {}",
                        node.entry.path
                    );
                }
                crate::filesystem::valid_name(&node.entry.name)?;
            }
        }
        Ok(())
    }
    pub fn destination(fs: &dyn FileSystem, path: &str) -> Result<Destination> {
        let canonical = fs.canonical_path(path)?;
        if !fs.stat(&canonical)?.is_dir {
            bail!("Choose a destination directory");
        }
        Ok((
            path.into(),
            canonical.clone(),
            fs.fingerprint(&canonical)?.map(|(id, _)| id),
        ))
    }
    pub fn validate_destination(&self, fs: &dyn FileSystem) -> Result<()> {
        if let Some((path, canonical, id)) = &self.destination {
            if fs.canonical_path(path)? != *canonical
                || fs.fingerprint(canonical)?.map(|(id, _)| id) != *id
            {
                bail!("Destination folder changed after queuing; choose it again: {path}");
            }
        }
        Ok(())
    }
    pub fn validate(&mut self, fs: &dyn FileSystem, ctx: &ContextJob) -> Result<()> {
        self.input.seek(SeekFrom::Start(0))?;
        loop {
            let mut line = String::new();
            if self.input.read_line(&mut line)? == 0 {
                break;
            }
            if let Some(node) = serde_json::from_str::<Option<Node>>(&line)? {
                node.validate(fs, ctx, true)?;
            }
        }
        Ok(())
    }
    pub fn validate_root(
        &mut self,
        fs: &dyn FileSystem,
        index: usize,
        ctx: &ContextJob,
    ) -> Result<()> {
        self.input.seek(SeekFrom::Start(self.roots[index]))?;
        let mut line = String::new();
        self.input.read_line(&mut line)?;
        let root: Node =
            serde_json::from_str::<Option<Node>>(&line)?.context("Missing queued root")?;
        root.validate(fs, ctx, true)?;
        let mut depth = usize::from(root.entry.is_dir && !root.entry.is_symlink);
        while depth > 0 {
            line.clear();
            if self.input.read_line(&mut line)? == 0 {
                bail!("Incomplete queued source snapshot");
            }
            if let Some(node) = serde_json::from_str::<Option<Node>>(&line)? {
                node.validate(fs, ctx, true)?;
                depth += usize::from(node.entry.is_dir && !node.entry.is_symlink);
            } else {
                depth -= 1;
            }
        }
        Ok(())
    }
}
struct CaptureScope<'a> {
    depth: usize,
    binding: Option<&'a crate::clipboard::Binding>,
    server_tree_support: Option<&'a mut Option<bool>>,
}

fn capture(
    fs: &dyn FileSystem,
    path: &str,
    output: &mut BufWriter<File>,
    ctx: &mut ContextJob,
    last: &mut Instant,
    scope: CaptureScope<'_>,
) -> Result<()> {
    ctx.check()?;
    if scope.depth > 256 {
        bail!("Directory nesting exceeds 256 levels");
    }
    let fingerprint = fs.fingerprint(path)?;
    let info = properties::get(fs, path)?;
    let directory = info.file.is_dir && !info.file.is_symlink;
    let server_tree = directory
        && scope.server_tree_support.is_some_and(|supported| {
            *supported.get_or_insert_with(|| fs.supports_tree_removal(&ctx.control.cancel))
        });
    ctx.check()?;
    let entries = if directory && !server_tree {
        Some(list(fs, path, &ctx.control.cancel)?)
    } else {
        None
    };
    let canonical = if info.file.is_symlink {
        None
    } else {
        Some(fs.canonical_path(path)?)
    };
    if server_tree {
        use crate::filesystem::is_non_root_posix_path;
        anyhow::ensure!(
            is_non_root_posix_path(path)
                && canonical.as_deref().is_some_and(is_non_root_posix_path),
            "Refusing to delete an ambiguous or root path: {path}"
        );
    }
    let mut node = Node {
        portable: crate::recovery::metadata_signature(info.clone())?,
        regular: !info.file.is_dir && !info.file.is_symlink && fs.regular_file(path)?,
        canonical,
        revision: info.revision,
        fingerprint,
        children: entries.as_ref().map(|v| children(v)),
        entry: info.file,
        digest: None,
        server_tree,
    };
    ctx.event.current = path.into();
    if let Some(binding) = scope.binding {
        binding.check_metadata(
            &node.entry,
            node.canonical.as_deref(),
            node.fingerprint.as_ref().map(|(id, _)| id.as_str()),
            &node.revision,
        )?;
    }
    if node.regular {
        ctx.event.total = ctx
            .event
            .total
            .checked_add(node.entry.size)
            .context("Transfer size overflow")?;
        {
            let mut reader = fs.reader(path)?.take(node.entry.size.saturating_add(1));
            let mut read = 0u64;
            let mut hash = Sha256::new();
            let mut bytes = vec![0; 256 * 1024];
            loop {
                ctx.check()?;
                let n = reader.read(&mut bytes)?;
                if n == 0 {
                    break;
                }
                read += n as u64;
                anyhow::ensure!(
                    read <= node.entry.size,
                    "Source size changed while checking: {path}"
                );
                hash.update(&bytes[..n]);
                ctx.event.bytes += n as u64;
                if last.elapsed().as_millis() >= 100 {
                    ctx.emit();
                    *last = Instant::now();
                }
            }
            anyhow::ensure!(
                read == node.entry.size,
                "Source size changed while checking: {path}"
            );
            node.digest = Some(hex(&hash.finalize()));
        }
    }
    node.validate(fs, ctx, false)?;
    if let Some(binding) = scope.binding {
        binding.check_digest(
            if node.entry.is_dir {
                node.children.as_deref()
            } else {
                node.digest.as_deref()
            },
            path,
        )?;
    }
    serde_json::to_writer(&mut *output, &Some(&node))?;
    output.write_all(b"\n")?;
    if last.elapsed().as_millis() >= 100 {
        ctx.emit();
        *last = Instant::now();
    }
    if let Some(entries) = entries {
        for entry in entries {
            capture(
                fs,
                &entry.path,
                output,
                ctx,
                last,
                CaptureScope {
                    depth: scope.depth + 1,
                    binding: None,
                    server_tree_support: None,
                },
            )?;
        }
        output.write_all(b"null\n")?;
    }
    Ok(())
}
