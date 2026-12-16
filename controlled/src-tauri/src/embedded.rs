//! (3.5.1) The DSH edition (`AfterSaleAssistant-x64-dsh.exe`) carries the pinned DSH bundle zip at the end of its
//! own file (format: `aftersale_core::embed`). This module finds it and reads it in place, no temporary copy.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use aftersale_core::embed::{self, Footer, FOOTER_LEN};

#[derive(Debug, Clone)]
pub struct EmbeddedZip {
    pub exe: PathBuf,
    pub footer: Footer,
}

impl EmbeddedZip {
    pub fn open(&self) -> io::Result<Slice> {
        Slice::open(&self.exe, self.footer.offset, Some(self.footer.len))
    }
}

static DSH: OnceLock<Option<EmbeddedZip>> = OnceLock::new();

/// The DSH zip inside this exe, if any (read once; the normal exe has none).
pub fn dsh() -> Option<&'static EmbeddedZip> {
    DSH.get_or_init(|| {
        let exe = std::env::current_exe().ok()?;
        let footer = read_footer(&exe)?;
        log::info!("this exe carries a DSH zip: {} bytes at {}, sha256 {}", footer.len, footer.offset, footer.sha256);
        Some(EmbeddedZip { exe, footer })
    })
    .as_ref()
}

fn read_footer(exe: &Path) -> Option<Footer> {
    let mut f = File::open(exe).ok()?;
    let len = f.metadata().ok()?.len();
    if len < FOOTER_LEN {
        return None;
    }
    f.seek(SeekFrom::End(-(FOOTER_LEN as i64))).ok()?;
    let mut tail = [0u8; FOOTER_LEN as usize];
    f.read_exact(&mut tail).ok()?;
    embed::parse_footer(&tail, len)
}

/// Read + Seek view of `len` bytes at `start` of a file (a zip reader sees only the zip).
pub struct Slice {
    f: File,
    start: u64,
    len: u64,
    pos: u64,
}

impl Slice {
    /// `len` None = up to the end of the file.
    pub fn open(path: &Path, start: u64, len: Option<u64>) -> io::Result<Slice> {
        let mut f = File::open(path)?;
        let len = match len {
            Some(l) => l,
            None => f.metadata()?.len().saturating_sub(start),
        };
        f.seek(SeekFrom::Start(start))?;
        Ok(Slice { f, start, len, pos: 0 })
    }
}

impl Read for Slice {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let rem = self.len.saturating_sub(self.pos);
        if rem == 0 || buf.is_empty() {
            return Ok(0);
        }
        let k = (buf.len() as u64).min(rem) as usize;
        let n = self.f.read(&mut buf[..k])?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for Slice {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let new = match to {
            SeekFrom::Start(p) => p as i128,
            SeekFrom::End(d) => self.len as i128 + d as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
        };
        if new < 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "seek before the start of the zip"));
        }
        let new = new as u64;
        self.f.seek(SeekFrom::Start(self.start + new))?;
        self.pos = new;
        Ok(new)
    }
}
