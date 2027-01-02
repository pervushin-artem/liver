//! Своя оболочка окна Liver: окно с системным WebView, значок в трее и меню — одна программа на
//! Windows, macOS и Linux. Она только исполняет: что открыть, что пустить и какими словами, решает
//! Node (`host.mjs`), которого спрашивают коротким запуском на каждый вопрос.
//!
//! - `options` — командная строка, `check` — проверка программы (`--check`), `reply` — ответы Node, `host` — вопросы к нему;
//! - `app` — состояние окна и обработка событий (`app/entry` — вход), `page` — страница в WebView и мост к ней;
//! - `access` — что страница может без спроса; `instance` — одна копия программы;
//! - `mark` — метка «окно открыто» до чистого выхода; `handover` — знаки программе, которая передала окно;
//!   `dialog` — вопросы и сообщения человеку, пока окно открыто;
//! - `inquiry` — вопрос странице, что на ней не закончено; `sentry` — присмотр за сервером панели,
//!   `watch` — отвечает ли он; `place` — место окна на экране; `log` — журнал окна; `report` — строки для проверок;
//! - `platform` — всё, чем отличаются системы. Вне его сравнений с именем системы нет.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod access;
mod app;
mod check;
mod dialog;
mod handover;
mod host;
mod inquiry;
mod instance;
mod log;
mod mark;
mod menus;
mod options;
mod page;
mod place;
mod platform;
mod reply;
mod report;
mod sentry;
mod watch;

use std::process::ExitCode;
use std::thread;

use serde_json::json;
use tao::event::Event as LoopEvent;
use tao::event_loop::EventLoopBuilder;

use crate::app::{App, Event};
use crate::host::Host;
use crate::instance::Instance;
use crate::mark::Failure;
use crate::options::Options;
use crate::reply::Action;
use crate::report::Report;

fn main() -> ExitCode {
    if let Some(code) = platform::run_tasks(std::env::args_os().skip(1)) {
        // Не ExitCode: он не больше 255, а «Нет» в окне UAC — 1223.
        std::process::exit(code);
    }
    platform::prepare();
    if options::wants_check(std::env::args_os().skip(1)) {
        return check::run();
    }
    let report = Report::from_env();
    match run(&report) {
        Ok(()) => ExitCode::SUCCESS,
        Err(Refusal { reason, text }) => {
            log::line(&reason);
            report.note(&json!({ "event": "error", "message": reason }));
            mark::fail(&Failure {
                reason,
                silent: false,
            });
            // Ждёт передающая программа — прежнее окно откроет и причину скажет она.
            if !report.active() && !handover::waiting() {
                platform::alert(&text);
            }
            ExitCode::FAILURE
        }
    }
}

/// Почему окна не будет: строка в журнал и слова человеку.
struct Refusal {
    reason: String,
    text: String,
}

impl From<String> for Refusal {
    fn from(reason: String) -> Self {
        let text = host::broken_text(&reason);
        Self { reason, text }
    }
}

/// Запуск: вопрос `start`, замок одной копии, цикл событий. Возвращается, только если окна не будет.
fn run(report: &Report) -> Result<(), Refusal> {
    let options = Options::parse(std::env::args_os().skip(1), std::env::current_exe().ok())?;
    let host = Host::new(&options.folder);
    let reply = host.ask(
        "start",
        &json!({ "hidden": options.hidden, "viaTask": options.via_task }),
    )?;
    let (start, ui) = match reply.action {
        Action::Exit => return Ok(()),
        Action::Open(start) => (*start, reply.ui.ok_or("start: no texts".to_owned())?),
        Action::Mismatch { protocol } => {
            return Err(Refusal {
                reason: host::mismatch(protocol),
                text: host::foreign_text(),
            });
        }
        other => return Err(format!("start: unexpected answer {other:?}").into()),
    };
    let command = report
        .command()
        .unwrap_or_else(|| if options.hidden { "login" } else { "start" }.to_owned());
    let Instance::First(mut first) = instance::claim(&start.profile, &start.secret, &command)?
    else {
        return Ok(());
    };
    log::open(&start.profile);
    mark::set(&start.profile);
    platform::connect()?;
    // Сразу, а не при первом показе: окно, запущенное значком, страницы ещё долго не открывает.
    wry::webview_version().map_err(|error| format!("no web engine: {error}"))?;
    let event_loop = EventLoopBuilder::<Event>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    if let Some(commands) = first.commands.take() {
        let proxy = proxy.clone();
        thread::spawn(move || {
            for command in commands {
                drop(proxy.send_event(Event::Request(command)));
            }
        });
    }
    let mut app = App::new(
        &event_loop,
        proxy,
        host,
        start,
        ui,
        options.hidden,
        report.clone(),
    )?;
    event_loop.run(move |event, _, control_flow| {
        // Место первой копии занято, пока живёт программа.
        let _ = &first;
        if matches!(event, LoopEvent::LoopDestroyed) {
            mark::clear();
        }
        app.handle(event, control_flow);
    })
}
