//! Permanent deletion uses a captured selection and removes privately claimed
//! entries. Server-side deletion claims the selected directory as a whole.
use super::{
    check_cancelled,
    snapshot::{Node, Snapshot},
    ContextJob,
};
use crate::{
    filesystem::{FileSystem, TreeRemoval},
    recovery::Claim,
};
use anyhow::{Context, Result};
use std::{
    fs::File,
    io::{BufRead, BufReader, Seek, SeekFrom},
    sync::atomic::AtomicBool,
    thread,
};

fn directory(node: &Node) -> bool {
    node.entry.is_dir && !node.entry.is_symlink
}

fn next(input: &mut BufReader<File>) -> Result<Option<Node>> {
    let mut line = String::new();
    anyhow::ensure!(
        input.read_line(&mut line)? > 0,
        "Incomplete deletion manifest"
    );
    Ok(serde_json::from_str(&line)?)
}
fn validate_children(
    input: &mut BufReader<File>,
    fs: &dyn FileSystem,
    parent: &str,
    cancel: &AtomicBool,
) -> Result<()> {
    while let Some(node) = next(input)? {
        let path = fs.join(parent, &node.entry.name);
        node.validate_claim(fs, &path, cancel, false)?;
        if directory(&node) {
            validate_children(input, fs, &path, cancel)?;
        }
    }
    Ok(())
}
fn claim<'a>(
    fs: &'a dyn FileSystem,
    node: &Node,
    path: &str,
    cancel: &AtomicBool,
) -> Result<Claim<'a>> {
    node.validate_claim(fs, path, cancel, false)?;
    let directory = directory(node);
    let claim = Claim::checked(
        fs,
        path,
        if directory {
            "delete-directory"
        } else {
            "delete-source"
        },
        node.digest.as_deref(),
    )?;
    if let Err(error) = node.validate_claim(fs, &claim.preserved, cancel, !directory) {
        return Err(claim.restore(error));
    }
    Ok(claim)
}

fn with_claim(
    fs: &dyn FileSystem,
    node: &Node,
    path: &str,
    cancel: &AtomicBool,
    remove: impl FnOnce(&str) -> Result<()>,
) -> Result<()> {
    let claim = claim(fs, node, path, cancel)?;
    if let Err(error) = remove(&claim.preserved) {
        return Err(claim.restore(error));
    }
    // Finalized removals must clear their records even after cancellation.
    claim.clear()
}

fn remove_leaf(
    fs: &dyn FileSystem,
    node: &Node,
    path: &str,
    cancel: &AtomicBool,
) -> (bool, Result<()>) {
    let mut removed = false;
    let result = with_claim(fs, node, path, cancel, |preserved| {
        check_cancelled(cancel)?;
        fs.remove_file(preserved)?;
        removed = true;
        Ok(())
    });
    (removed, result)
}

fn leaf_progress(ctx: &mut ContextJob, node: &Node, removed: bool) {
    if removed {
        let bytes = node.digest.as_ref().map_or(0, |_| node.entry.size);
        ctx.progress(bytes, &node.entry.path);
    }
}

fn remove_leaves(
    fs: &dyn FileSystem,
    parent: &str,
    leaves: &mut Vec<Node>,
    ctx: &mut ContextJob,
) -> Result<()> {
    let Some(first) = leaves.first() else {
        return Ok(());
    };
    ctx.event.current.clone_from(&first.entry.path);
    ctx.emit();
    if let [node] = leaves.as_slice() {
        let path = fs.join(parent, &node.entry.name);
        let (removed, result) = remove_leaf(fs, node, &path, &ctx.control.cancel);
        leaf_progress(ctx, node, removed);
        leaves.clear();
        return result;
    }

    // Let each in-flight leaf finish or restore its own claim before a
    // directory can be removed or restored. Stop at this batch on any error.
    let cancel = ctx.control.cancel.as_ref();
    let results = thread::scope(|scope| {
        let pending: Vec<_> = leaves
            .iter()
            .map(|node| {
                thread::Builder::new().spawn_scoped(scope, move || {
                    let path = fs.join(parent, &node.entry.name);
                    remove_leaf(fs, node, &path, cancel)
                })
            })
            .collect();
        pending
            .into_iter()
            .map(|worker| match worker {
                Ok(worker) => worker
                    .join()
                    .unwrap_or_else(|_| (false, Err(anyhow::anyhow!("Deletion worker panicked")))),
                Err(error) => (false, Err(error.into())),
            })
            .collect::<Vec<_>>()
    });
    let mut errors = Vec::new();
    for (node, (removed, result)) in leaves.drain(..).zip(results) {
        leaf_progress(ctx, &node, removed);
        if let Err(error) = result {
            if error.to_string() != "Cancelled" {
                errors.push(format!("{}: {error:#}", node.entry.path));
            }
        }
    }
    anyhow::ensure!(errors.is_empty(), "{}", errors.join("\n"));
    ctx.check()
}

fn remove_directory(
    input: &mut BufReader<File>,
    fs: &dyn FileSystem,
    node: &Node,
    path: &str,
    root: bool,
    ctx: &mut ContextJob,
) -> Result<()> {
    ctx.event.current.clone_from(&node.entry.path);
    ctx.emit();
    let cancel = ctx.control.cancel.clone();
    with_claim(fs, node, path, &cancel, |preserved| {
        if root {
            let children = input.stream_position()?;
            validate_children(input, fs, preserved, &cancel)?;
            input.seek(SeekFrom::Start(children))?;
        }
        let limit = fs.deletion_parallelism().max(1);
        let mut leaves = Vec::new();
        while let Some(child) = next(input)? {
            if directory(&child) {
                remove_leaves(fs, preserved, &mut leaves, ctx)?;
                let path = fs.join(preserved, &child.entry.name);
                remove_directory(input, fs, &child, &path, false, ctx)?;
            } else {
                leaves.push(child);
                if leaves.len() == limit {
                    remove_leaves(fs, preserved, &mut leaves, ctx)?;
                }
            }
        }
        remove_leaves(fs, preserved, &mut leaves, ctx)?;
        ctx.check()?;
        fs.remove_empty_dir(preserved)
    })
}

pub(super) fn run(
    snapshot: &mut Snapshot,
    fs: &dyn FileSystem,
    index: usize,
    ctx: &mut ContextJob,
) -> Result<()> {
    snapshot
        .input
        .seek(SeekFrom::Start(snapshot.roots[index]))?;
    let node = next(&mut snapshot.input)?.context("Missing deletion root")?;
    let path = &node.entry.path;
    if let Some(canonical) = node.server_tree_path() {
        node.validate(fs, ctx, false)?;
        let cancel = &ctx.control.cancel;
        let claim = claim(fs, &node, canonical, cancel)?;
        match fs.remove_claimed_tree(&claim.preserved, cancel) {
            TreeRemoval::Removed => claim.clear(),
            TreeRemoval::Stopped(error) => Err(claim.restore(error)),
            TreeRemoval::Unconfirmed(error) => anyhow::bail!(
                "{error:#}; check the server before recovering {}; recovery record {}",
                claim.preserved,
                claim.journal
            ),
        }
    } else if directory(&node) {
        remove_directory(&mut snapshot.input, fs, &node, path, true, ctx)
    } else {
        let (removed, result) = remove_leaf(fs, &node, path, &ctx.control.cancel);
        leaf_progress(ctx, &node, removed);
        result
    }
}
