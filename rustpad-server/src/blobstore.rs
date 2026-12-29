//! One seam between "bytes the server stores" and "where they are stored".
//!
//! Binary file content and chat images live in SQLite BLOB columns today, which
//! is what makes the database file grow with content rather than with
//! structure: one pasted screenshot outweighs every document in an org, and no
//! quota can be metered while the two are the same number. This module is the
//! place that changes, so the call sites that read and write bytes never have to
//! care whether the answer is a column or an object.
//!
//! Two backends exist now:
//!
//! - [`BlobStore::inline`] keeps bytes in the row. It is the default, and it
//!   stays the default, because an install that upgrades silently into a
//!   directory-backed store would find its documented backup — `.backup` of the
//!   `.db` file — no longer contains its content.
//! - [`BlobStore::fs`] writes objects under a directory. Set `BLOB_BACKEND=fs`
//!   to opt in, and `BLOB_DIR` to choose where; it defaults beside the database.
//!
//! An S3-compatible backend (R2) belongs here too and is deliberately not
//! invented here: it needs a client dependency chosen first, and its
//! consistency and deletion semantics differ enough to deserve their own change.
//!
//! Deletes are lazy on purpose. A missing object is reported, never silently
//! treated as an empty file, because a lost blob that reads as blank is a data
//! loss story that never gets told.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use rand::RngCore;

static STORE: OnceLock<BlobStore> = OnceLock::new();
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
enum Inner {
    /// Bytes live in the `data` column of the row that owns them.
    Inline,
    /// Bytes live in `dir`, named after the key.
    Fs { dir: PathBuf },
}

/// A place to put bytes, and the keys that find them again.
#[derive(Debug, Clone)]
pub struct BlobStore {
    inner: Inner,
}

impl BlobStore {
    /// Store the bytes in their current column. Always succeeds.
    pub fn inline() -> Self {
        Self { inner: Inner::Inline }
    }

    /// Store the bytes as objects under `dir`, creating it if needed. Fails if
    /// the directory cannot be written, so a host with a read-only filesystem is
    /// discovered at boot instead of at the first upload.
    pub fn fs(dir: impl AsRef<Path>) -> io::Result<Self> {
        let dir = dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir)?;
        // Prove it is writable rather than trusting the mode bits: a read-only
        // mount reports the directory as existing and readable.
        let probe = dir.join(format!(".nodarc-write-probe-{:016x}", rand::random::<u64>()));
        check_writable(&probe)?;
        Ok(Self {
            inner: Inner::Fs { dir },
        })
    }

    /// Select the backend explicitly. An absent setting keeps the original
    /// inline default. An invalid setting or unavailable object directory
    /// must not silently change the storage/encryption contract.
    pub fn from_env(db_path: &str) -> Result<Self, &'static str> {
        use std::env::VarError;
        let backend = match std::env::var("BLOB_BACKEND") {
            Ok(value) => value,
            Err(VarError::NotPresent) => return Ok(Self::inline()),
            Err(_) => return Err("BLOB_BACKEND must be inline or fs"),
        };
        if backend == "inline" {
            return Ok(Self::inline());
        }
        if backend != "fs" {
            return Err("BLOB_BACKEND must be inline or fs");
        }
        let dir = match std::env::var("BLOB_DIR") {
            Ok(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
            Ok(_) | Err(VarError::NotPresent) => {
                let db_path = db_path.strip_prefix("sqlite://").unwrap_or(db_path);
                parent_of(db_path.split('?').next().unwrap_or(db_path)).join("blobs")
            }
            Err(_) => return Err("BLOB_DIR is invalid"),
        };
        Self::fs(&dir).map_err(|_| "BLOB_BACKEND=fs requires a writable BLOB_DIR")
    }

    /// A short name for logs and the owner console.
    pub fn mode(&self) -> &'static str {
        match &self.inner {
            Inner::Inline => "inline",
            Inner::Fs { .. } => "fs",
        }
    }

    /// Legacy raw object behavior, tested for existing stores. The application
    /// must not call this to place new content in fs mode: it seals instead.
    #[cfg(test)]
    fn store(&self, bytes: &[u8]) -> Option<String> {
        if self.is_inline() {
            return None;
        }
        let key = content_key(bytes);
        self.put(&key, bytes).then_some(key)
    }

    /// True when the row's `data` column is still the source of truth.
    pub fn is_inline(&self) -> bool {
        matches!(self.inner, Inner::Inline)
    }

    /// Where objects live, when they do.
    pub fn dir(&self) -> Option<&Path> {
        match &self.inner {
            Inner::Inline => None,
            Inner::Fs { dir } => Some(dir),
        }
    }

    /// Write `bytes` under `key`. False means the object write failed; an fs
    /// content caller must fail rather than fall back to inline plaintext.
    pub fn put(&self, key: &str, bytes: &[u8]) -> bool {
        let Inner::Fs { dir } = &self.inner else {
            return false;
        };
        let Some(path) = safe_path(dir, key) else {
            log::error!("refused to write a blob with an unsafe key");
            return false;
        };
        // Write-then-rename: a reader either sees the whole previous object or
        // the whole new one, never a half-written file.
        let tmp = {
            let nonce = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let mut random = [0u8; 8];
            rand::thread_rng().fill_bytes(&mut random);
            let suffix = u64::from_be_bytes(random) ^ nonce;
            PathBuf::from(format!("{}.{}.tmp", path.display(), suffix))
        };
        if fs::write(&tmp, bytes).is_err() {
            let _ = fs::remove_file(&tmp);
            return false;
        }
        match fs::rename(&tmp, &path) {
            Ok(()) => true,
            Err(_) => {
                let _ = fs::remove_file(&tmp);
                log::error!("cannot move blob into place");
                false
            }
        }
    }

    /// Read a stored object. `None` means the key was never stored here; an
    /// existing-but-unreadable object is logged, because those two look the same
    /// to the caller and very different to the person whose file is missing.
    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        let Inner::Fs { dir } = &self.inner else {
            return None;
        };
        let path = safe_path(dir, key)?;
        match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(_) => {
                log::error!("cannot read stored blob");
                None
            }
        }
    }

    /// Every object this store holds, as keys. A temporary file left by an
    /// interrupted write is removed here rather than listed, because nothing can
    /// ever name it.
    pub fn object_keys(&self) -> Vec<String> {
        let Inner::Fs { dir } = &self.inner else {
            return Vec::new();
        };
        let Ok(entries) = fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut keys = Vec::new();
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(String::from) else {
                continue;
            };
            if name.contains(".tmp") {
                let _ = fs::remove_file(entry.path());
                continue;
            }
            keys.push(name);
        }
        keys
    }

    /// Drop an object. Missing is success; only a real failure is reported.
    pub fn delete(&self, key: &str) -> io::Result<()> {        let Inner::Fs { dir } = &self.inner else {
            return Ok(());
        };
        let Some(path) = safe_path(dir, key) else {
            return Ok(());
        };
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }
}

use sha2::{Digest, Sha256};

/// The object name for a byte string: its SHA-256, hex encoded. Two rows with
/// the same content therefore agree on one object without being told about each
/// other, which is why a copy never has to write bytes.
pub fn content_key(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Install the process-wide store once, at boot. Returns the mode for logging.
pub fn init(db_path: &str) -> Result<&'static str, &'static str> {
    if let Some(existing) = STORE.get() {
        return Ok(existing.mode());
    }
    let store = BlobStore::from_env(db_path)?;
    let _ = STORE.set(store);
    Ok(STORE.get().expect("initialized store").mode())
}

/// The configured store. Before boot chooses it, tests/internal constructors
/// may use an inline store without pinning the global configuration.
pub fn store() -> &'static BlobStore {
    static INLINE: OnceLock<BlobStore> = OnceLock::new();
    STORE.get().unwrap_or_else(|| INLINE.get_or_init(BlobStore::inline))
}

/// Keys become file names, so anything path-shaped is refused outright rather
/// than sanitised — the callers generate them, so a separator here is a bug.
fn safe_path(dir: &Path, key: &str) -> Option<PathBuf> {
    let ok = !key.is_empty()
        && !key.contains('/')
        && !key.contains('\\')
        && !key.contains("..")
        && !key.starts_with('.')
        && key.len() <= 128
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if ok {
        Some(dir.join(key))
    } else {
        None
    }
}

// Only unlink a probe that this invocation created. In particular an existing
// entry is never opened for writing, including when two startup probes overlap.
fn check_writable(probe: &Path) -> io::Result<()> {
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(probe)?;
    let written = file.write_all(b"ok");
    drop(file);
    let removed = fs::remove_file(probe);
    written.and(removed)
}

fn parent_of(path: &str) -> PathBuf {
    Path::new(path)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fs_startup_preserves_existing_probe_names() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join(".cortex-write-probe");
        fs::write(&existing, b"keep me").unwrap();

        // Exercise a name collision deterministically before the real startup path.
        assert_eq!(check_writable(&existing).unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        let store = BlobStore::fs(dir.path()).unwrap();
        assert_eq!(store.dir(), Some(dir.path()));
        assert_eq!(fs::read(&existing).unwrap(), b"keep me");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    fn temp_dir() -> PathBuf {
        let mut dir = std::env::temp_dir();
        let mut random = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut random);
        dir.push(format!("cortex-blobs-{:016x}", u64::from_be_bytes(random)));
        dir
    }

    #[test]
    fn inline_backend_stores_nothing_outside_the_row() {
        let store = BlobStore::inline();
        assert!(store.is_inline());
        assert!(!store.put("f1", b"payload"));
        assert_eq!(store.get("f1"), None);
        assert!(store.delete("f1").is_ok());
    }

    #[test]
    fn fs_backend_round_trips_and_replaces() {
        let dir = temp_dir();
        let store = BlobStore::fs(&dir).expect("writable probe dir");
        assert!(!store.is_inline());
        assert!(store.put("f1", b"first".as_slice()));
        assert_eq!(store.get("f1").as_deref(), Some(b"first".as_slice()));
        assert!(store.put("f1", b"second".as_slice()));
        assert_eq!(store.get("f1").as_deref(), Some(b"second".as_slice()));
        // No temporary files are left behind by a replacement.
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
            .count();
        assert_eq!(leftovers, 0);
        store.delete("f1").unwrap();
        assert_eq!(store.get("f1"), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unsafe_keys_never_escape_the_directory() {
        let dir = temp_dir();
        let store = BlobStore::fs(&dir).unwrap();
        for key in ["../escape", "a/b", "..", ".hidden", ""] {
            assert!(!store.put(key, b"x"), "{key} must be refused");
        }
        assert!(!dir.join("..").join("escape").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_non_writable_directory_is_rejected() {
        // A file cannot serve as the object directory, so the probe write fails.
        let dir = temp_dir();
        fs::create_dir_all(&dir).unwrap();
        let blocker = dir.join("blobs");
        fs::write(&blocker, b"not a directory").unwrap();
        let store = BlobStore::fs(&blocker);
        assert!(store.is_err(), "a non-writable target must be rejected");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn content_addressed_store_dedupes_and_reads_back() {
        let dir = temp_dir();
        let store = BlobStore::fs(&dir).unwrap();
        let key = store.store(b"same bytes".as_slice()).expect("fs stores");
        assert_eq!(key, content_key(b"same bytes"));
        // Storing the same content again yields the same single object.
        assert_eq!(store.store(b"same bytes".as_slice()).as_deref(), Some(key.as_str()));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(store.get(&key).as_deref(), Some(b"same bytes".as_slice()));
        assert_eq!(BlobStore::inline().store(b"x".as_slice()), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleting_a_missing_object_is_not_an_error() {
        let dir = temp_dir();
        let store = BlobStore::fs(&dir).unwrap();
        assert!(store.delete("never-existed").is_ok());
        let _ = fs::remove_dir_all(&dir);
    }
}
