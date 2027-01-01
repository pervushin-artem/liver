//! Окна системы, пока открыто окно Liver. Цикл событий при них стоит, но программа жива: второму запуску об этом
//! говорит `is_open` (src/instance.rs).

use std::sync::atomic::{AtomicBool, Ordering};

use crate::platform;

static OPEN: AtomicBool = AtomicBool::new(false);

/// Ждёт ли человека вопрос или сообщение.
pub fn is_open() -> bool {
    OPEN.load(Ordering::SeqCst)
}

pub fn confirm(title: &str, detail: &str, buttons: [&str; 2]) -> bool {
    during(|| platform::confirm(title, detail, buttons))
}

/// Сообщение, после которого окно работает дальше.
pub fn notice(text: &str) {
    during(|| platform::alert(text));
}

fn during<T>(show: impl FnOnce() -> T) -> T {
    OPEN.store(true, Ordering::SeqCst);
    let answer = show();
    OPEN.store(false, Ordering::SeqCst);
    answer
}
