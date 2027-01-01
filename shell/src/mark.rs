//! Метка «окно открыто» — `open.json` в профиле окна. Снимает её только чистый выход: «Закрыть программу»,
//! выключение компьютера, просьба системы завершиться. Осталась, а программы нет — она упала; написано почему —
//! окно не смогло открыться и само это сказало. Читает её следующее открытие Liver (console-core/window-runs.mjs).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;

use crate::{log, platform};

static FILE: OnceLock<PathBuf> = OnceLock::new();
static FAILED: AtomicBool = AtomicBool::new(false);

/// Почему окна не будет.
#[derive(Debug, Clone)]
pub struct Failure {
    pub reason: String,
    /// Не сбой, а молчание: страница не открылась в срок. Такое бывает и от медленного компьютера.
    pub silent: bool,
}

/// Окно открывается: зовёт первая копия.
pub fn set(profile: &Path) {
    let file = FILE.get_or_init(|| profile.join("open.json"));
    write(file, None);
    platform::on_terminate(file);
}

/// Чистый выход.
pub fn clear() {
    if let (Some(file), false) = (FILE.get(), FAILED.load(Ordering::SeqCst)) {
        drop(std::fs::remove_file(file));
    }
}

/// Окна не будет, и сказать об этом Node не вышло: причину прочтёт следующее открытие.
pub fn fail(failure: &Failure) {
    FAILED.store(true, Ordering::SeqCst);
    if let Some(file) = FILE.get() {
        write(file, Some(failure));
    }
}

fn write(file: &Path, failure: Option<&Failure>) {
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |now| now.as_millis());
    let mark = json!({
        "pid": std::process::id(),
        "at": u64::try_from(at).unwrap_or(u64::MAX),
        "version": env!("CARGO_PKG_VERSION"),
        // Сеанс Linux: вместе с ним экран забирают у всех программ, и это не падение.
        "session": std::env::var("XDG_SESSION_ID").unwrap_or_default(),
        "failure": failure.map(|failure| &failure.reason),
        "silent": failure.is_some_and(|failure| failure.silent),
    });
    let written = platform::create_private_file(file)
        .and_then(|mut out| out.write_all(mark.to_string().as_bytes()));
    if let Err(error) = written {
        log::line(format_args!("open.json: {error}"));
    }
}
