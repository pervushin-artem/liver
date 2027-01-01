//! Вопрос странице «что на тебе не закончено»: зачем спросили, какой ответ — на него, сколько ждать.
//! Спрашивают один раз за раз: новый вопрос отменяет прежний.

use std::time::{Duration, Instant};

/// Дольше этого ответа не ждут: страница зависла или остановлена вопросом `confirm()`.
const TIMEOUT: Duration = Duration::from_secs(3);

/// Зачем спросили.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// Окно лежит в трее: можно ли отпустить страницу.
    Release,
    /// Программу запустили ещё раз: войти по свежей ссылке, только если ничего не потеряется.
    Revisit,
    /// «Обновить окно»: незаконченное — только с согласия человека.
    Reload,
    /// Вход готов: открыть его поверх страницы или оставить её.
    Arrive,
}

#[derive(Debug, Default)]
pub struct Inquiry {
    last: u64,
    open: Option<(Why, Instant)>,
}

impl Inquiry {
    /// Новый вопрос; его номер страница вернёт с ответом.
    pub fn ask(&mut self, why: Why) -> u64 {
        self.last += 1;
        self.open = Some((why, Instant::now() + TIMEOUT));
        self.last
    }

    /// Зачем спрашивали, если ответ — на последний вопрос и его ещё ждут.
    pub fn answered(&mut self, number: u64) -> Option<Why> {
        if number != self.last {
            return None;
        }
        self.open.take().map(|(why, _)| why)
    }

    /// Зачем спрашивали, если ответа не дождались.
    pub fn expired(&mut self) -> Option<Why> {
        self.until().filter(|until| Instant::now() >= *until)?;
        self.open.take().map(|(why, _)| why)
    }

    pub fn forget(&mut self) {
        self.open = None;
    }

    /// Ответа ждёт не отпускание: оно других вопросов не перебивает.
    pub fn is_urgent(&self) -> bool {
        self.until().is_some()
    }

    /// Когда перестать ждать; отпускание не торопится — оно спросит снова само.
    pub fn until(&self) -> Option<Instant> {
        self.open
            .filter(|(why, _)| *why != Why::Release)
            .map(|(_, until)| until)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_last_question_is_answered_and_once() {
        let mut inquiry = Inquiry::default();
        let first = inquiry.ask(Why::Release);
        assert!(!inquiry.is_urgent() && inquiry.until().is_none());
        let second = inquiry.ask(Why::Reload);
        assert!(inquiry.is_urgent() && inquiry.until().is_some());
        assert_eq!(inquiry.expired(), None, "there is time yet");
        assert_eq!(inquiry.answered(first), None);
        assert_eq!(inquiry.answered(second), Some(Why::Reload));
        assert_eq!(inquiry.answered(second), None);
        let forgotten = inquiry.ask(Why::Revisit);
        inquiry.forget();
        assert_eq!(inquiry.answered(forgotten), None);
    }
}
