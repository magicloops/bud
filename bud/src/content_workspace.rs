//! Private, offline-capable checkouts. Only work/ is eligible for publication.
use crate::{cli_content::MAX_FILE, mirror::valid_path};
use anyhow::{ensure, Context, Result};
use rustix::fs::{openat, statat, AtFlags, Dir, FileType, Mode, OFlags, CWD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, Metadata, Permissions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

#[derive(Serialize, Deserialize, PartialEq, Debug)]
pub struct Source {
    pub text: String,
    pub executable: bool,
}
pub type Tree = BTreeMap<String, Source>;

#[derive(Serialize, Deserialize, PartialEq, Debug)]
pub struct Scope {
    pub bud_id: String,
    pub thread_id: String,
    pub machine_id: String,
    pub session_id: String,
}

#[derive(Deserialize, Serialize, PartialEq, Debug)]
pub struct Entry {
    pub path: String,
    pub size: usize,
    pub executable: bool,
    pub sha256: String,
}

impl Entry {
    pub fn verify(&self, bytes: &[u8]) -> Result<()> {
        ensure!(
            self.size == bytes.len() && self.sha256 == format!("{:x}", Sha256::digest(bytes)),
            "content mismatch for {:?}",
            self.path
        );
        Ok(())
    }
}

const OPEN: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

fn identity(m: &Metadata) -> (u64, u64) {
    (m.dev(), m.ino())
}

fn fingerprint(m: &Metadata) -> ((u64, u64), u64, i64, i64, i64, i64) {
    (
        identity(m),
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec(),
    )
}

fn walk(
    dir: &File,
    prefix: &str,
    mirror: bool,
    tree: &mut Tree,
    entries: &mut usize,
) -> Result<()> {
    let before = dir.metadata()?;
    for item in Dir::read_from(dir)? {
        let item = item?;
        let name = item.file_name().to_str()?;
        if matches!(name, "." | "..") {
            continue;
        }
        *entries += 1;
        ensure!(*entries <= 4096, "too many entries");
        let path = format!("{prefix}{name}");
        ensure!(
            path.encode_utf16().count() <= 200
                && !name.starts_with('.')
                && name.trim() == name
                && !name.contains(['\\', '\n', '\r']),
            "invalid path {path:?}"
        );
        if let Some(skill) = path.split('/').nth(1) {
            ensure!(
                skill.len() <= 64
                    && skill.split('-').all(|s| !s.is_empty()
                        && s.bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())),
                "invalid skill {skill:?}"
            );
        }
        let stat = statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        let kind = FileType::from_raw_mode(stat.st_mode);
        let directory = kind == FileType::Directory;
        ensure!(
            directory || kind == FileType::RegularFile,
            "links and special files are unsupported: {path:?}"
        );
        let flags = if directory {
            OPEN | OFlags::DIRECTORY
        } else {
            OPEN
        };
        let file = File::from(
            openat(dir, name, flags, Mode::empty()).with_context(|| format!("open {path:?}"))?,
        );
        let meta = file.metadata()?;
        ensure!(
            meta.ino() == stat.st_ino && meta.is_dir() == directory,
            "changed during scan: {path:?}"
        );
        if directory {
            ensure!(
                path == "skills" || path.starts_with("skills/"),
                "unsupported directory {path:?}"
            );
            walk(&file, &format!("{path}/"), mirror, tree, entries)?;
            continue;
        }
        ensure!(
            valid_path(&path) && meta.is_file() && (mirror || meta.nlink() == 1),
            "invalid file or hard link: {path:?}"
        );
        ensure!(tree.len() < 500, "more than 500 files");
        let executable = meta.mode() & 0o111 != 0;
        if mirror {
            ensure!(
                meta.mode() & 0o7777 == if executable { 0o555 } else { 0o444 },
                "invalid mirror mode for {path:?}"
            );
        }
        let limit = if path == "BUD.md" {
            ensure!(!executable, "BUD.md cannot be executable");
            24 * 1024
        } else {
            MAX_FILE
        };
        let mut text = String::new();
        (&file)
            .take(limit as u64 + 1)
            .read_to_string(&mut text)
            .with_context(|| format!("read {path:?} as UTF-8"))?;
        ensure!(
            text.len() <= limit && !text.contains('\0'),
            "oversized or non-text file {path:?}"
        );
        ensure!(
            meta.len() == text.len() as u64 && fingerprint(&meta) == fingerprint(&file.metadata()?),
            "changed during scan: {path:?}"
        );
        ensure!(
            tree.insert(path, Source { text, executable }).is_none(),
            "duplicate file"
        );
    }
    ensure!(
        fingerprint(&before) == fingerprint(&dir.metadata()?),
        "directory changed during scan: {prefix:?}"
    );
    Ok(())
}

fn scan(path: &Path, expected: (u64, u64), mirror: bool) -> Result<Tree> {
    let dir = File::from(openat(CWD, path, OPEN | OFlags::DIRECTORY, Mode::empty())?);
    ensure!(identity(&dir.metadata()?) == expected, "replaced root");
    let mut tree = Tree::new();
    walk(&dir, "", mirror, &mut tree, &mut 0)?;
    ensure!(
        identity(&path.symlink_metadata()?) == expected,
        "root changed during scan"
    );
    Ok(tree)
}

#[derive(Serialize, Deserialize)]
struct Base {
    root: (u64, u64),
    scope: Scope,
    commit: Option<String>,
    files: Tree,
}

pub struct Draft {
    pub work: PathBuf,
    base: Base,
}

fn regular(path: &Path) -> Result<File> {
    let f = File::from(openat(CWD, path, OPEN, Mode::empty())?);
    let meta = f.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1,
        "invalid checkout metadata"
    );
    Ok(f)
}

impl Draft {
    pub fn create(
        parent: &Path,
        scope: Scope,
        commit: Option<String>,
        root: Option<&Path>,
        manifest: &[Entry],
    ) -> Result<Self> {
        let mut files = Tree::new();
        if let Some(sha) = &commit {
            let root = root.context("missing mirror root")?;
            ensure!(
                root.is_absolute()
                    && root.ends_with(format!("buds/{}/commits/{sha}", scope.bud_id)),
                "wrong mirror root"
            );
            files = scan(root, identity(&root.symlink_metadata()?), true)?;
        }
        let mut seen = BTreeSet::new();
        ensure!(files.len() == manifest.len(), "incomplete mirror");
        for entry in manifest {
            let file = files.get(&entry.path).context("missing mirror file")?;
            ensure!(
                seen.insert(&entry.path) && file.executable == entry.executable,
                "manifest mismatch"
            );
            entry.verify(file.text.as_bytes())?;
        }

        let dir = tempfile::Builder::new()
            .prefix("content-")
            .tempdir_in(parent)?;
        fs::set_permissions(dir.path(), Permissions::from_mode(0o700))?;
        let work = dir.path().join("work");
        fs::create_dir(&work)?;
        for (path, file) in &files {
            let out = work.join(path);
            fs::create_dir_all(out.parent().unwrap())?;
            let mut copy = File::create_new(out)?;
            copy.write_all(file.text.as_bytes())?;
            copy.set_permissions(Permissions::from_mode(if file.executable {
                0o700
            } else {
                0o600
            }))?;
        }
        let root = identity(&work.metadata()?);
        ensure!(scan(&work, root, false)? == files, "incomplete checkout");
        let draft = Self {
            work,
            base: Base {
                root,
                scope,
                commit,
                files,
            },
        };
        File::create_new(dir.path().join("lock"))?;
        draft.save()?;
        let _ = dir.keep();
        Ok(draft)
    }

    pub fn find(cwd: &Path) -> Result<Self> {
        let work = cwd
            .ancestors()
            .find(|p| {
                p.ends_with("work")
                    && p.parent()
                        .is_some_and(|parent| parent.join("base.json").is_file())
            })
            .context("run inside a bud content checkout")?;
        let f = regular(&work.with_file_name("base.json"))?;
        // Even a full 500-file tree, JSON-escaped, fits inside this bound.
        ensure!(
            f.metadata()?.len() <= 800 * 1024 * 1024,
            "oversized checkout metadata"
        );
        let base: Base = serde_json::from_reader(BufReader::new(f))?;
        ensure!(
            base.commit
                .as_deref()
                .is_none_or(crate::cli_content::revision)
                && base.files.len() <= 500
                && base.files.keys().all(|s| valid_path(s)),
            "invalid checkout metadata"
        );
        Ok(Self {
            work: work.to_owned(),
            base,
        })
    }

    fn dir(&self) -> &Path {
        self.work.parent().unwrap()
    }
    pub fn lock(&self) -> Result<File> {
        let lock = regular(&self.dir().join("lock"))?;
        lock.try_lock()
            .context("another publication is using this checkout")?;
        Ok(lock)
    }
    pub fn parent(&self) -> Option<&str> {
        self.base.commit.as_deref()
    }
    pub fn scope(&self) -> &Scope {
        &self.base.scope
    }
    pub fn files(&self) -> &Tree {
        &self.base.files
    }

    pub fn snapshot(&self) -> Result<Tree> {
        let files = scan(&self.work, self.base.root, false)?;
        ensure!(
            files == scan(&self.work, self.base.root, false)?,
            "checkout changed during scan"
        );
        Ok(files)
    }

    fn save(&self) -> Result<()> {
        let tmp = NamedTempFile::new_in(self.dir())?;
        let mut writer = BufWriter::new(tmp.as_file());
        serde_json::to_writer(&mut writer, &self.base)?;
        writer.flush()?;
        drop(writer);
        tmp.as_file().sync_all()?;
        tmp.persist(self.dir().join("base.json"))?;
        File::open(self.dir())?.sync_all()?;
        Ok(())
    }

    pub fn pending(&self) -> Result<Option<String>> {
        let path = self.dir().join("pending");
        match path.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            other => other?,
        };
        let mut id = String::new();
        regular(&path)?.take(27).read_to_string(&mut id)?;
        Ok(Some(
            crate::cli::request_id(&id).map_err(anyhow::Error::msg)?,
        ))
    }

    pub fn remember(&self, id: &str) -> Result<()> {
        let mut tmp = NamedTempFile::new_in(self.dir())?;
        tmp.write_all(id.as_bytes())?;
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(self.dir().join("pending"))?;
        File::open(self.dir())?.sync_all()?;
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        fs::remove_file(self.dir().join("pending"))?;
        File::open(self.dir())?.sync_all()?;
        Ok(())
    }

    pub fn advance(&mut self, commit: String, files: Tree) -> Result<()> {
        self.base.commit = Some(commit);
        self.base.files = files;
        self.save()?;
        self.clear()
    }

    pub fn cleanup(&self) -> Result<()> {
        ensure!(
            self.pending()?.is_none() && self.snapshot()? == self.base.files,
            "draft has further changes"
        );
        for entry in fs::read_dir(self.dir())? {
            ensure!(
                matches!(
                    entry?.file_name().to_str(),
                    Some("work" | "base.json" | "lock")
                ),
                "extra checkout files"
            );
        }
        fs::remove_dir_all(self.dir())?;
        Ok(())
    }
}

pub fn changed<'a>(base: &'a Tree, files: &'a Tree) -> impl Iterator<Item = &'a String> {
    base.keys()
        .chain(files.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|path| base.get(*path) != files.get(*path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn scope() -> Scope {
        Scope {
            bud_id: "bud".into(),
            thread_id: "thread".into(),
            machine_id: "machine".into(),
            session_id: "session".into(),
        }
    }

    #[test]
    fn verify_exact_held_tree_then_review_independently_after_pruning() {
        let dir = tempfile::tempdir().unwrap();
        let sha = "a".repeat(40);
        let root = dir.path().join("buds/bud/commits").join(&sha);
        fs::create_dir_all(&root).unwrap();
        let file = root.join("BUD.md");
        fs::write(&file, b"base").unwrap();
        fs::set_permissions(&file, Permissions::from_mode(0o444)).unwrap();
        let object = dir.path().join("object");
        fs::hard_link(&file, &object).unwrap();
        let mut entry = Entry {
            path: "BUD.md".into(),
            size: 4,
            sha256: format!("{:x}", Sha256::digest(b"base")),
            executable: true,
        };
        let create = |entry: &Entry| {
            Draft::create(
                dir.path(),
                scope(),
                Some(sha.clone()),
                Some(&root),
                std::slice::from_ref(entry),
            )
        };
        assert!(create(&entry).is_err());
        entry.executable = false;
        let draft = create(&entry).unwrap();
        entry.sha256 = "0".repeat(64);
        assert!(create(&entry).is_err());
        fs::write(draft.work.join("BUD.md"), "local").unwrap();
        assert_eq!(fs::read_to_string(&object).unwrap(), "base");
        fs::remove_dir_all(root).unwrap();
        fs::remove_file(object).unwrap();
        let recovered = Draft::find(&draft.work).unwrap();
        assert_eq!(recovered.files()["BUD.md"].text, "base");
        assert_eq!(recovered.snapshot().unwrap()["BUD.md"].text, "local");
        assert!(recovered.cleanup().is_err());
        assert!(draft.work.exists());
    }

    #[test]
    fn invalid_or_incomplete_scans_never_become_deletions() {
        let dir = tempfile::tempdir().unwrap();
        let draft = Draft::create(dir.path(), scope(), None, None, &[]).unwrap();
        let root = &draft.work;
        let path = root.join("BUD.md");
        let outside = dir.path().join("outside");
        fs::write(&outside, "private").unwrap();
        symlink(&outside, &path).unwrap();
        assert!(draft.snapshot().is_err());
        fs::remove_file(&path).unwrap();
        fs::hard_link(&outside, &path).unwrap();
        assert!(draft.snapshot().is_err());
        fs::remove_file(&path).unwrap();
        for bytes in [vec![0xff], vec![0], vec![1; 24 * 1024 + 1]] {
            fs::write(&path, bytes).unwrap();
            assert!(draft.snapshot().is_err());
        }
        fs::write(&path, "safe").unwrap();
        fs::set_permissions(&path, Permissions::from_mode(0o700)).unwrap();
        assert!(draft.snapshot().is_err());
        fs::remove_file(&path).unwrap();
        symlink(dir.path(), root.join("skills")).unwrap();
        assert!(draft.snapshot().is_err());
        fs::remove_file(root.join("skills")).unwrap();
        let _socket = std::os::unix::net::UnixListener::bind(&path).unwrap();
        assert!(draft.snapshot().is_err());
        fs::remove_file(&path).unwrap();
        fs::write(root.join(".env"), "").unwrap();
        assert!(draft.snapshot().is_err());
        fs::rename(root, dir.path().join("moved")).unwrap();
        fs::create_dir(root).unwrap();
        assert!(draft.snapshot().is_err());
        assert_eq!(fs::read_to_string(outside).unwrap(), "private");
    }
}
