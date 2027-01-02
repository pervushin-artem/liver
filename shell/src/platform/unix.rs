//! Общее у Linux и macOS.

use std::ffi::{CString, OsString};
use std::fs::{File, OpenOptions};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use tao::window::Window;

/// Прав администратора у Liver здесь нет, и задач для них тоже.
pub fn run_tasks(_args: impl Iterator<Item = OsString>) -> Option<i32> {
    None
}

/// Говорить об окне нечего (`join_taskbar`).
pub type Taskbar = serde::de::IgnoredAny;

/// Окно к значку программы ставит сама система: по пакету `Liver.app` или имени программы (`linux.rs`, `prepare`).
pub fn join_taskbar(_window: &Window, _taskbar: &Taskbar) -> Result<(), String> {
    Ok(())
}

/// Здесь система такого разрешения не спрашивает.
pub fn let_come_forward(_pid: u32) {}

/// Файл, который убирает просьба системы завершиться.
static LEFTOVER: OnceLock<CString> = OnceLock::new();

extern "C" fn terminated(_signal: libc::c_int) {
    // SAFETY: unlink и _exit разрешены в обработчике сигнала; строка живёт до конца программы.
    unsafe {
        if let Some(file) = LEFTOVER.get() {
            libc::unlink(file.as_ptr());
        }
        libc::_exit(0)
    }
}

/// Прямо в обработчике, а не событием: завершиться просят и программу, у которой цикл событий завис.
pub fn on_terminate(file: &Path) {
    let Ok(file) = CString::new(file.as_os_str().as_bytes()) else {
        return;
    };
    if LEFTOVER.set(file).is_err() {
        return;
    }
    let handler = terminated as extern "C" fn(libc::c_int);
    for signal in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT] {
        // SAFETY: обработчик — функция нужного вида и живёт до конца программы.
        unsafe { libc::signal(signal, handler as *const () as libc::sighandler_t) };
    }
}

pub fn bundled_node(program: &Path) -> PathBuf {
    program
        .join("runtime")
        .join("node")
        .join("bin")
        .join("node")
}

pub fn create_private_file(path: &Path) -> std::io::Result<File> {
    // Права действуют только при создании, поэтому прежний файл не дописывается, а удаляется.
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

pub fn append_private_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn private_file_is_private_even_over_an_open_one() {
        let path = std::env::temp_dir().join(format!("liver-shell-private-{}", std::process::id()));
        std::fs::write(&path, "old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666)).unwrap();
        let file = create_private_file(&path).unwrap();
        let meta = file.metadata().unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(meta.len(), 0);
    }
}
