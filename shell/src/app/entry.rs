//! Вход в панель. Страницу, на которой начатое, вход не перечитывает: она входит заново сама и
//! продолжает (web-panel/public/app-api.js). Потерять начатое может только человек — согласием на
//! вопрос «Обновить окно».

use std::time::Instant;

use serde_json::json;

use super::{App, Asked, LOAD_TIMEOUT, log};
use crate::inquiry::Why;
use crate::page::Place;
use crate::reply::Question;
use crate::{dialog, handover};

/// Страница не сказала в срок, что на ней не закончено: зависла или её скрипт остановлен вопросом
/// `confirm()`. Это не «ничего». Перейти с такой страницы движок не может — её закрывают.
const SILENT: &str = "silent";

/// Что Node велел открыть.
#[derive(Debug)]
pub(super) enum Arrival {
    Panel {
        url: String,
        origin: String,
    },
    /// Своя страница: вход не удался.
    Own {
        html: String,
        message: String,
    },
}

impl App {
    /// Войти заново по просьбе человека, не потеряв незаконченного: сначала спросить страницу.
    pub(super) fn enter(&mut self, why: Why) {
        if self.ready && !self.loading {
            self.inquire(why);
        } else {
            self.login();
        }
    }

    pub(super) fn inquire(&mut self, why: Why) {
        let Some(page) = &self.page else { return };
        log("held", page.ask_held(self.inquiry.ask(why)));
    }

    /// Срок ответа вышел.
    pub(super) fn on_silent_page(&mut self, why: Why) {
        self.on_held(why, SILENT, None);
    }

    /// Страница сказала, что на ней не закончено (пусто — ничего).
    pub(super) fn on_held(&mut self, why: Why, held: &str, place: Option<Place>) {
        // Пока она отвечала, страница упала, окно открыли или начался вход.
        let late = match why {
            Why::Release => self.wanted || self.loading,
            Why::Revisit | Why::Reload => self.loading,
            Why::Arrive => false,
        };
        if late || !self.ready {
            return;
        }
        if !held.is_empty() {
            self.report.note(&json!({ "event": "held", "by": held }));
        }
        match why {
            Why::Arrive => {
                let Some(arrival) = self.arrival.take() else {
                    return;
                };
                if held.is_empty() {
                    self.settle(arrival);
                } else {
                    self.stay(arrival, held);
                }
            }
            Why::Release if held.is_empty() => self.drop_page(place),
            Why::Revisit if held.is_empty() => self.login(),
            Why::Release | Why::Revisit => {}
            Why::Reload => {
                if held.is_empty() {
                    self.login();
                } else if self.may_lose() {
                    self.close_silent(held);
                    self.login();
                    self.agreed = true;
                }
            }
        }
    }

    fn close_silent(&mut self, held: &str) {
        if held == SILENT {
            self.kill_page();
        }
    }

    /// Человек согласен потерять незаконченное. У проверочной копии за экраном никого нет.
    fn may_lose(&self) -> bool {
        let Question {
            title,
            detail,
            ok,
            cancel,
        } = &self.ui.reload;
        self.report.active() || dialog::confirm(title, detail, [ok, cancel])
    }

    /// Войти в панель по свежей ссылке. Повторная просьба, пока идёт вход, — тот же вход.
    pub(super) fn login(&mut self) {
        if self.loading {
            return;
        }
        self.loading = true;
        self.deadline = None;
        self.opening += 1;
        self.agreed = false;
        self.arrival = None;
        self.inquiry.forget();
        self.sentry.rest();
        self.ask("login", Asked::Login, json!({}));
        // WebView строится, пока Node достаёт ссылку. Не построился — скажет open_panel.
        if self.wanted {
            log("WebView", self.ensure_page().map(|_| ()));
        }
    }

    /// Node ответил, что открыть. На странице могли начать что-то с тех пор, а сторож сервера и
    /// истёкшая сессия входят и вовсе без человека — спросить её.
    pub(super) fn arrive(&mut self, arrival: Arrival) {
        if !self.ready || self.agreed {
            return self.settle(arrival);
        }
        self.arrival = Some(arrival);
        self.inquire(Why::Arrive);
    }

    fn settle(&mut self, arrival: Arrival) {
        match arrival {
            Arrival::Panel { url, origin } => self.open_panel(&url, &origin),
            Arrival::Own { html, message } => self.open_own(&html, &message),
        }
    }

    /// Страница остаётся: по ссылке она входит сама, а о неудаче входа говорят её же запросы.
    fn stay(&mut self, arrival: Arrival, held: &str) {
        match arrival {
            // Сервер на другом порту: прежняя страница с ним говорить не может.
            Arrival::Panel { ref origin, .. } if self.access.origin().as_ref() != Some(origin) => {
                self.close_silent(held);
                return self.settle(arrival);
            }
            Arrival::Panel { url, .. } => {
                if let Some(page) = &self.page {
                    log("renew", page.renew(&url));
                }
                self.last_login = Some(Instant::now());
                self.report.note(&json!({ "event": "renew" }));
            }
            Arrival::Own { message, .. } => {
                log::line(&message);
                self.report
                    .note(&json!({ "event": "error", "message": message }));
            }
        }
        self.loaded();
        self.follow();
    }

    fn open_panel(&mut self, url: &str, origin: &str) {
        self.access.open_panel(origin);
        self.follow();
        // Запуск значком: сервер поднят, страницы нет, пока окно не открыли; ссылка — одноразовая.
        if self.page.is_none() && !self.wanted {
            self.loading = false;
            return handover::shown();
        }
        self.report.note(&json!({ "event": "login" }));
        // Страница могла упасть, пока Node доставал ссылку: её ошибка к этому открытию не относится.
        self.opening += 1;
        self.loading = true;
        self.ready = false;
        self.deadline = Some(Instant::now() + LOAD_TIMEOUT);
        let opened = self.ensure_page().and_then(|page| page.open_panel(url));
        self.page_result(opened);
    }

    fn open_own(&mut self, html: &str, message: &str) {
        self.report
            .note(&json!({ "event": "error", "message": message }));
        self.loading = false;
        self.ready = false;
        self.deadline = None;
        self.follow();
        if self.page.is_none() && !self.wanted {
            return handover::shown();
        }
        self.deadline = Some(Instant::now() + LOAD_TIMEOUT);
        let opened = self.ensure_page().and_then(|page| page.open_own(html));
        self.page_result(opened);
    }
}
