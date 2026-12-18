//! Temporary files owned by native file export sessions.
//!
//! Kept free of Tauri dependencies so session lifetimes, filename sanitization,
//! and chunked writes can be unit-tested standalone.

use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

#[cfg(any(desktop, test))]
use std::path::Path;

pub const MAX_CHUNK_SIZE: usize = 1024 * 1024;
pub const MAX_ACTIVE_UPLOADS: usize = 16;
pub const MAX_EXPORT_BYTES: u64 = 512 * 1024 * 1024;
const MAX_FILENAME_BYTES: usize = 255;

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

fn is_windows_reserved_name(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let fallback_stem = "export";
    let dot = value.rfind('.');
    let raw_ext = dot.filter(|&index| index > 0).map_or("", |index| &value[index..]);
    let keep_ext = !raw_ext.is_empty() && raw_ext.len() + fallback_stem.len() <= max_bytes;
    let ext = if keep_ext { raw_ext } else { "" };
    let budget = max_bytes - ext.len();
    let stem = if keep_ext {
        &value[..dot.unwrap()]
    } else {
        value
    };

    let mut out = String::new();
    for ch in stem.chars() {
        if out.len() + ch.len_utf8() > budget {
            break;
        }
        out.push(ch);
    }

    let final_stem = if keep_ext {
        out.as_str()
    } else {
        out.trim_end_matches(['.', ' '])
    };
    let final_stem = if final_stem.is_empty() || matches!(final_stem, "." | "..") {
        fallback_stem
    } else {
        final_stem
    };
    format!("{final_stem}{ext}")
}

/// Validates an incoming export filename and sanitizes platform-unsafe characters
/// (such as Windows-illegal characters, trailing dots/spaces, reserved device names,
/// and filenames longer than 255 UTF-8 bytes).
pub fn prepare_filename(filename: &str) -> Result<String, String> {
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

    let replaced: String = filename
        .chars()
        .map(|ch| {
            if matches!(ch, ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = replaced.trim().trim_end_matches(['.', ' ']);
    if trimmed.is_empty() || matches!(trimmed, "." | "..") {
        return Ok("export".to_string());
    }

    let stem = trimmed.split('.').next().unwrap_or("");
    let safe = if is_windows_reserved_name(stem) {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    };

    Ok(truncate_utf8(&safe, MAX_FILENAME_BYTES))
}

/// A staged file that stays alive until native saving or sharing completes.
/// Dropping it removes its session directory.
#[derive(Debug)]
pub struct ExportFile {
    pub path: PathBuf,
    #[cfg_attr(not(desktop), allow(dead_code))]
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
    max_export_bytes: u64,
}

impl ExportFiles {
    pub fn new(root: PathBuf) -> Result<Self, String> {
        Self::with_max_export_bytes(root, MAX_EXPORT_BYTES)
    }

    fn with_max_export_bytes(root: PathBuf, max_export_bytes: u64) -> Result<Self, String> {
        // Reclaim any interrupted sessions from a previous launch of this app.
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root)
            .map_err(|error| format!("Cannot create export directory: {error}"))?;
        Ok(Self {
            root,
            uploads: HashMap::new(),
            max_export_bytes,
        })
    }

    pub fn begin(&mut self, filename: &str) -> Result<String, String> {
        if self.uploads.len() >= MAX_ACTIVE_UPLOADS {
            return Err("Too many concurrent export sessions".into());
        }
        let safe_filename = prepare_filename(filename)?;
        let id = format!(
            "rmt-export-{}-{}",
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        );
        let directory = self.root.join(&id);
        fs::create_dir(&directory)
            .map_err(|error| format!("Cannot create export session: {error}"))?;
        let item = ExportFile {
            path: directory.join(&safe_filename),
            filename: safe_filename,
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
        } else if next_total.is_none_or(|total| total > self.max_export_bytes) {
            Err(format!(
                "Export file size must not exceed {} bytes",
                self.max_export_bytes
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

/// Moves a staged export file to the user-selected destination, falling back to
/// copying when `rename` fails (for example across drives or filesystems).
#[cfg(any(desktop, test))]
pub fn move_staged_file(source: &Path, destination: &Path) -> Result<(), String> {
    if fs::rename(source, destination).is_ok() {
        return Ok(());
    }
    fs::copy(source, destination)
        .map(|_| ())
        .map_err(|error| format!("Could not save the exported file: {error}"))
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
        assert_eq!(
            fs::read(&staged.path).unwrap(),
            &[0x89, b'P', b'N', b'G', 0x00, 0xFF]
        );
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

    #[test]
    fn sanitizes_windows_unsafe_and_overlong_filenames() {
        assert_eq!(
            prepare_filename("Line 1: East*?.json").unwrap(),
            "Line 1_ East__.json"
        );
        assert_eq!(prepare_filename("report.json... ").unwrap(), "report.json");
        assert_eq!(prepare_filename("CON.json").unwrap(), "_CON.json");
        assert_eq!(prepare_filename("nul").unwrap(), "_nul");
        assert_eq!(prepare_filename("...").unwrap(), "export");

        let long_name = format!("{}.json", "线".repeat(120));
        let sanitized = prepare_filename(&long_name).unwrap();
        assert!(sanitized.len() <= MAX_FILENAME_BYTES);
        assert!(sanitized.ends_with(".json"));
        assert!(sanitized.starts_with("线"));
    }

    #[test]
    fn enforces_max_active_uploads_and_max_export_bytes() {
        let dir = TestDirectory::new();
        let mut files = ExportFiles::with_max_export_bytes(dir.exports(), 16).unwrap();

        let mut ids = Vec::new();
        for index in 0..MAX_ACTIVE_UPLOADS {
            ids.push(files.begin(&format!("file_{index}.json")).unwrap());
        }
        assert!(files.begin("overflow.json").is_err());

        let first = ids.pop().unwrap();
        files.append(&first, &[1u8; 10]).unwrap();
        assert!(files.append(&first, &[2u8; 7]).is_err());
        // Failed append removes the session, freeing a slot.
        let replacement = files.begin("replacement.json").unwrap();
        files.abort(&replacement);
        for id in ids {
            files.abort(&id);
        }
    }

    #[test]
    fn abort_cleans_up_staged_directory() {
        let dir = TestDirectory::new();
        let mut files = ExportFiles::new(dir.exports()).unwrap();
        let id = files.begin("aborted.json").unwrap();
        let session_dir = dir.exports().join(&id);
        assert!(session_dir.exists());
        files.abort(&id);
        assert!(!session_dir.exists());
    }

    #[test]
    fn move_staged_file_moves_and_overwrites_destination() {
        let dir = TestDirectory::new();
        let mut files = ExportFiles::new(dir.exports()).unwrap();
        let id = files.begin("map.json").unwrap();
        files.append(&id, b"{\"v\":2}").unwrap();
        let staged = files.finish(&id).unwrap();

        let destination = dir.0.join("saved.json");
        fs::write(&destination, b"{\"v\":1}").unwrap();

        move_staged_file(&staged.path, &destination).unwrap();
        drop(staged);

        assert_eq!(fs::read(&destination).unwrap(), b"{\"v\":2}");
    }
}
