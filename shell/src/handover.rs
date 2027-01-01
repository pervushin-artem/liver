//! Передача окна от программы на Electron (desktop/handover.mjs): она ждёт знаков в файле
//! `LIVER_WINDOW_HANDOVER` и, пока он есть, сама скажет человеку о неудаче. Файла нет — окно передано.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;

fn file() -> Option<PathBuf> {
    std::env::var_os("LIVER_WINDOW_HANDOVER")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Передающая программа ещё ждёт.
pub fn waiting() -> bool {
    file().is_some_and(|file| file.exists())
}

/// Окно с открывшейся страницей на экране, а при запуске значком — значок стоит и Node отвечает.
pub fn shown() {
    let Some(file) = file() else { return };
    // Файла нет — ждать уже некому, и заново он не создаётся.
    if let Ok(mut marks) = OpenOptions::new().append(true).open(file) {
        drop(marks.write_all(b"shown\n"));
    }
}
