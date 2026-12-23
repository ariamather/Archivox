//! Available bytes for the identity performing the native SQLite writes.

use std::path::Path;

#[cfg(unix)]
pub(in crate::library) fn available(path: &Path) -> Option<u64> {
    // A fixed native executable and a native absolute DB path keep this probe
    // independent of the renderer and of the shell search path. POSIX -P keeps
    // the filesystem on a single line; -k requests 1024-byte blocks.
    let output = std::process::Command::new("/bin/df").args(["-P", "-k"]).arg(path)
        .env_clear().env("LC_ALL", "C").output().ok()?;
    if !output.status.success() { return None; }
    df_bytes(std::str::from_utf8(&output.stdout).ok()?)
}

#[cfg(unix)]
fn df_bytes(output: &str) -> Option<u64> {
    let mut lines = output.lines();
    let header = lines.next()?;
    let line = lines.next()?;
    if !header.contains("Available") || lines.next().is_some() { return None; }
    let mut fields = line.split_whitespace();
    fields.next()?; // Filesystem name.
    fields.next()?.parse::<u64>().ok()?; // Total blocks.
    fields.next()?.parse::<u64>().ok()?; // Used blocks.
    let free = fields.next()?.parse::<i128>().ok()?.max(0);
    fields.next()?.strip_suffix('%')?.parse::<u64>().ok()?;
    fields.next()?; // Mount point.
    u64::try_from(free).ok()?.checked_mul(1024)
}

#[cfg(windows)]
pub(in crate::library) fn available(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(directory: *const u16, available: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    }

    let parent = path.parent()?;
    let directory: Vec<u16> = parent.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // The UTF-16 path lives through the call and the only non-null output is
    // a writable u64. The API reports bytes available to this process's user.
    let success = unsafe { GetDiskFreeSpaceExW(directory.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
    (success != 0).then_some(free)
}

#[cfg(not(any(unix, windows)))]
pub(in crate::library) fn available(_: &Path) -> Option<u64> { None }
