//! Журнал окна: `window.log` в его профиле и stderr. У программы, открытой ярлыком, stderr нет, а
//! закрытый он не должен ронять окно — поэтому запись здесь, а не `eprintln!`, который на нём
//! паникует. Сюда же пишет stderr Node, которого спрашивает `host`.

use std::fmt::Display;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::platform;

/// Журнал прошлых запусков длиннее этого уходит в `window.old.log`.
const KEEP: u64 = 256 * 1024;
/// За один запуск больше этого не пишется: ошибка по кругу не займёт диск.
const LIMIT: u64 = 1024 * 1024;

static FILE: Mutex<Option<File>> = Mutex::new(None);

/// Начать журнал в папке профиля. До этого строки идут только в stderr.
pub fn open(folder: &Path) {
    match start(folder) {
        Ok(file) => *current() = Some(file),
        Err(error) => line(format_args!("window.log: {error}")),
    }
}

fn start(folder: &Path) -> io::Result<File> {
    let path = folder.join("window.log");
    if fs::metadata(&path).is_ok_and(|meta| meta.len() > KEEP) {
        // Занят прежним процессом — дописывается тот же.
        drop(fs::rename(&path, folder.join("window.old.log")));
    }
    platform::append_private_file(&path)
}

fn current() -> MutexGuard<'static, Option<File>> {
    FILE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Место ещё есть.
fn has_room(file: &File) -> bool {
    file.metadata().is_ok_and(|meta| meta.len() < LIMIT)
}

/// Записать строку. Не вышло — окну это не мешает.
pub fn line(text: impl Display) {
    let line = format!("{} liver-shell: {text}\n", stamp(SystemTime::now()));
    drop(io::stderr().write_all(line.as_bytes()));
    if let Some(file) = current().as_mut().filter(|file| has_room(file)) {
        drop(file.write_all(line.as_bytes()));
    }
}

/// stderr дочерней программы — в тот же журнал: файлом, а не трубой, которая пропала бы вместе с окном.
pub fn child_stderr() -> Stdio {
    match current().as_ref() {
        Some(file) if !has_room(file) => Stdio::null(),
        Some(file) => file.try_clone().map_or_else(|_| Stdio::null(), Stdio::from),
        None => Stdio::inherit(),
    }
}

/// Время по UTC, как его пишет Node: 2026-12-31T23:59:59Z.
fn stamp(now: SystemTime) -> String {
    let seconds = now.duration_since(UNIX_EPOCH).map_or(0, |at| at.as_secs());
    let (days, rest) = (seconds / 86_400, seconds % 86_400);
    // Календарь с 1 марта 0000 года: високосный день — последним в году, 400 лет — 146 097 дней.
    let day = days + 719_468;
    let (era, day) = (day / 146_097, day % 146_097);
    let year = (day - day / 1_460 + day / 36_524 - day / 146_096) / 365;
    let day = day - (365 * year + year / 4 - year / 100);
    let index = (5 * day + 2) / 153;
    let date = day - (153 * index + 2) / 5 + 1;
    let month = if index < 10 { index + 3 } else { index - 9 };
    let year = era * 400 + year + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{date:02}T{:02}:{:02}:{:02}Z",
        rest / 3_600,
        rest / 60 % 60,
        rest % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn stamps() {
        for (seconds, text) in [
            (0, "1970-01-01T00:00:00Z"),
            (951_782_400, "2000-02-29T00:00:00Z"),
            (1_709_251_199, "2024-02-29T23:59:59Z"),
            (1_798_761_599, "2026-12-31T23:59:59Z"),
            (4_107_542_400, "2100-03-01T00:00:00Z"),
        ] {
            assert_eq!(stamp(UNIX_EPOCH + Duration::from_secs(seconds)), text);
        }
    }

    #[test]
    fn a_long_log_steps_aside_and_a_short_one_goes_on() {
        let folder = std::env::temp_dir().join(format!("liver-shell-log-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join("window.log");
        start(&folder).unwrap().write_all(b"one\n").unwrap();
        start(&folder).unwrap().write_all(b"two\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\ntwo\n");
        fs::write(&path, "x".repeat(300 * 1024)).unwrap();
        assert_eq!(start(&folder).unwrap().metadata().unwrap().len(), 0);
        assert!(folder.join("window.old.log").is_file());
        fs::remove_dir_all(&folder).unwrap();
    }
}
