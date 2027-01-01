//! Присмотр за сервером панели: пока он отвечает — `watch`, замолчал — сторож в Node
//! (`host.mjs guard`), и снова `watch`. Сторож не запустился — передышка, с каждым отказом длиннее.

use std::time::{Duration, Instant};

use serde_json::json;

use crate::host::{Guard, Host};
use crate::log;
use crate::reply::Reply;
use crate::watch::Watch;

/// Передышка перед новым сторожем, когда прежний не запустился; с каждым отказом подряд — вдвое больше.
const PAUSE: Duration = Duration::from_secs(5);
/// Больше этого числа удвоений (чуть больше пяти минут) передышка не растёт.
const DOUBLINGS: u32 = 6;

pub struct Sentry {
    watch: Watch,
    guard: Option<Guard>,
    /// Номер сторожа: ответ прежнего ничего не значит.
    number: u64,
    /// Сколько сторожей подряд не запустилось.
    failures: u32,
    follow_at: Option<Instant>,
    /// Когда сервер поднимали последний раз.
    revived: Option<Instant>,
}

impl Sentry {
    pub fn new(watch: Watch) -> Self {
        Self {
            watch,
            guard: None,
            number: 0,
            failures: 0,
            follow_at: None,
            revived: None,
        }
    }

    pub fn follow(&mut self, origin: Option<&str>) {
        self.follow_at = None;
        self.watch.follow(origin);
    }

    /// Идёт вход: сервер поднимает он, присматривать не за чем.
    pub fn rest(&mut self) {
        self.guard = None;
        self.follow(None);
    }

    /// Сторож не запустился или сломался: следить снова, но не сразу.
    pub fn follow_later(&mut self) {
        self.follow_at = Some(Instant::now() + pause(self.failures));
        self.failures = self.failures.saturating_add(1);
    }

    /// Когда кончится передышка.
    pub fn follow_at(&self) -> Option<Instant> {
        self.follow_at
    }

    pub fn shown(&mut self, shown: bool) {
        self.watch.shown(shown);
        if let Some(guard) = &mut self.guard {
            guard.shown(shown);
        }
    }

    pub fn is_guarding(&self) -> bool {
        self.guard.is_some()
    }

    /// Сервер замолчал: дальше решает сторож; `answer` получает его номер и ответ.
    pub fn guard(
        &mut self,
        host: &Host,
        origin: &str,
        shown: bool,
        answer: impl FnOnce(u64, Result<Reply, String>) + Send + 'static,
    ) {
        self.number += 1;
        let number = self.number;
        let since_revive = self.revived.map(|at| at.elapsed().as_secs() * 1000);
        let input = json!({ "origin": origin, "shown": shown, "sinceReviveMs": since_revive });
        match host.guard(&input, move |reply| answer(number, reply)) {
            Ok(guard) => self.guard = Some(guard),
            Err(error) => {
                log::line(format_args!("guard: {error}"));
                self.follow_later();
            }
        }
    }

    /// Ответил нынешний сторож: он своё отработал.
    pub fn answered(&mut self, number: u64) -> bool {
        number == self.number && self.guard.take().is_some()
    }

    /// Ответ понятный: сторожа запускаются.
    pub fn works(&mut self) {
        self.failures = 0;
    }

    pub fn revived(&mut self) {
        self.revived = Some(Instant::now());
    }
}

/// Передышка после стольких отказов сторожа подряд.
fn pause(failures: u32) -> Duration {
    PAUSE * 2_u32.pow(failures.min(DOUBLINGS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pause_grows_up_to_a_limit() {
        let seconds = |failures| pause(failures).as_secs();
        assert_eq!([seconds(0), seconds(1), seconds(2)], [5, 10, 20]);
        assert_eq!(seconds(6), 320);
        assert_eq!(seconds(u32::MAX), 320);
    }
}
