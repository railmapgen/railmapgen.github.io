//! Temporary files owned by Apple export sessions.
//!
//! Kept free of Tauri dependencies so session lifetimes and chunked writes can
//! be unit-tested standalone with `rustc --test`.

use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

pub const MAX_CHUNK_SIZE: usize = 1024 * 1024;
pub const MAX_ACTIVE_UPLOADS: usize = 16;
pub const MAX_EXPORT_BYTES: u64 = 512 * 1024 * 1024;
static NEXT_ID: AtomicU64 = AtomicU64::new(0);

fn validate_filename(filename: &str) -> Result<(), String> {
    if filename.trim().is_empty()
        || matches!(filename, "." | "..")
        || filename.contains(['/', '\\'])
        || filename.chars().any(char::is_control)
    {
        return Err(
            "Export filename must be a nonempty filename without path separators or control characters"
                .into(),
        );
    }
    Ok(())
}

/// A staged file that stays alive until native sharing or saving completes.
/// Dropping it removes its session directory.
#[derive(Debug)]
pub struct ExportFile {
    pub path: PathBuf,
    #[cfg_attr(target_os = "ios", allow(dead_code))]
    pub filename: String,
    directory: PathBuf,
}

impl Drop for ExportFile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

// Field order closes the file handle before removing its directory on drop.
struct Upload {
    file: File,
    bytes_written: u64,
    item: ExportFile,
}

pub struct ExportFiles {
    root: PathBuf,
    uploads: HashMap<String, Upload>,
}

impl ExportFiles {
    pub fn new(root: PathBuf) -> Result<Self, String> {
        // Reclaim any interrupted sessions from a previous launch of this app.
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root)
            .map_err(|error| format!("Cannot create export directory: {error}"))?;
        Ok(Self {
            root,
            uploads: HashMap::new(),
        })
    }

    pub fn begin(&mut self, filename: &str) -> Result<String, String> {
        if self.uploads.len() >= MAX_ACTIVE_UPLOADS {
            return Err("Too many concurrent export sessions".into());
        }
        validate_filename(filename)?;
        let id = format!(
            "rmt-export-{}-{}",
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        );
        let directory = self.root.join(&id);
        fs::create_dir(&directory)
            .map_err(|error| format!("Cannot create export session: {error}"))?;
        let item = ExportFile {
            path: directory.join(filename),
            filename: filename.into(),
            directory,
        };
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&item.path)
            .map_err(|error| format!("Cannot create export file: {error}"))?;
        self.uploads.insert(
            id.clone(),
            Upload {
                file,
                bytes_written: 0,
                item,
            },
        );
        Ok(id)
    }

    pub fn append(&mut self, id: &str, bytes: &[u8]) -> Result<(), String> {
        let upload = self
            .uploads
            .get_mut(id)
            .ok_or_else(|| "Unknown or completed export session".to_string())?;
        let next_total = upload.bytes_written.checked_add(bytes.len() as u64);
        let result = if bytes.len() > MAX_CHUNK_SIZE {
            Err(format!(
                "Export chunks must not exceed {MAX_CHUNK_SIZE} bytes"
            ))
        } else if next_total.is_none_or(|total| total > MAX_EXPORT_BYTES) {
            Err(format!(
                "Export file size must not exceed {MAX_EXPORT_BYTES} bytes"
            ))
        } else {
            upload
                .file
                .write_all(bytes)
                .map(|()| {
                    upload.bytes_written = next_total.unwrap();
                })
                .map_err(|error| format!("Cannot write export file: {error}"))
        };
        if result.is_err() {
            self.uploads.remove(id);
        }
        result
    }

    pub fn finish(&mut self, id: &str) -> Result<ExportFile, String> {
        let Upload { file, item, .. } = self
            .uploads
            .remove(id)
            .ok_or_else(|| "Unknown or completed export session".to_string())?;
        drop(file);
        Ok(item)
    }

    pub fn abort(&mut self, id: &str) {
        self.uploads.remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "rmt-files-test-{}-{}",
                std::process::id(),
                NEXT_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn exports(&self) -> PathBuf {
            self.0.join("exports")
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn streams_binary_chunks_and_cleans_up_on_drop() {
        let dir = TestDirectory::new();
        let mut files = ExportFiles::new(dir.exports()).unwrap();
        let id = files.begin("线路图.png").unwrap();
        files.append(&id, &[0x89, b'P', b'N', b'G']).unwrap();
        files.append(&id, &[0x00, 0xFF]).unwrap();
        let staged = files.finish(&id).unwrap();
        assert_eq!(fs::read(&staged.path).unwrap(), &[0x89, b'P', b'N', b'G', 0x00, 0xFF]);
        let path = staged.path.clone();
        drop(staged);
        assert!(!path.exists());
    }

    #[test]
    fn startup_reclaims_stale_exports() {
        let dir = TestDirectory::new();
        let stale = dir.exports().join("rmt-export-old");
        fs::create_dir_all(&stale).unwrap();
        fs::write(stale.join("partial.png"), b"old").unwrap();
        let _files = ExportFiles::new(dir.exports()).unwrap();
        assert!(!stale.exists());
    }

    #[test]
    fn rejects_invalid_filenames_and_oversized_chunks() {
        let dir = TestDirectory::new();
        let mut files = ExportFiles::new(dir.exports()).unwrap();
        for bad in ["", "  ", ".", "..", "a/b.png", "a\\b.png", "a\u{0085}b.png"] {
            assert!(files.begin(bad).is_err(), "should reject {bad:?}");
        }
        let id = files.begin("map.png").unwrap();
        let oversized = vec![0u8; MAX_CHUNK_SIZE + 1];
        assert!(files.append(&id, &oversized).is_err());
        // Aborting an already-failed session is idempotent.
        files.abort(&id);
    }
}
