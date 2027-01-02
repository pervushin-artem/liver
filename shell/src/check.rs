//! `liver-shell --check`: годится ли программа на этом компьютере. Открывает свою страницу в невидимом окне
//! и отвечает строкой JSON в stdout: `{"ok":true,"version":…,"protocol":…,"engine":…}` и код 0 либо
//! `{"ok":false,…,"reason":…}` и код 1. Нет библиотеки, без которой программа не запускается вовсе
//! (WebKitGTK на Linux), — код и причину в stderr даёт сама система.
//! Ни `host.mjs`, ни профиль окна, ни работающая копия для этого не нужны.

use std::convert::Infallible;
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::rc::Rc;
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::json;
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{Window, WindowBuilder};
use wry::{WebContext, WebView, WebViewBuilder};

use crate::host::PROTOCOL;
use crate::page::{Hooks, PageEvent};
use crate::{log, platform};

/// Страница не открылась за этот срок — не откроется.
const LIMIT: Duration = Duration::from_secs(30);
/// Ответ даётся и тогда, когда главный поток завис внутри движка или системы: больше `LIMIT` на уборку папки.
const HARD_LIMIT: Duration = Duration::from_secs(40);
/// Заголовок ставит скрипт страницы: пришёл — движок рисует и исполняет.
const WORKS: &str = "liver-shell works";

type Outcome = Result<(), String>;

pub fn run() -> ExitCode {
    thread::spawn(|| {
        thread::sleep(HARD_LIMIT);
        let works = answer(Err("the web engine or the screen does not respond"));
        std::process::exit(i32::from(!works));
    });
    let Err(reason) = open();
    answer(Err(&reason));
    ExitCode::FAILURE
}

/// Возвращается, только если до страницы не дошло.
fn open() -> Result<Infallible, String> {
    platform::connect()?;
    let engine = wry::webview_version().map_err(|error| format!("no web engine: {error}"))?;
    let folder = Folder::new()?;
    let mut event_loop = EventLoopBuilder::<Outcome>::with_user_event().build();
    platform::stay_behind(&mut event_loop);
    let proxy = event_loop.create_proxy();
    let window = WindowBuilder::new()
        .with_title("Liver")
        .with_visible(false)
        .build(&event_loop)
        .map_err(|error| format!("window: {error}"))?;
    let deadline = Instant::now() + LIMIT;
    let mut page = None;
    // Исчезают в этом порядке: страница, окно, папка.
    let mut place = Some((window, folder));
    event_loop.run(move |event, _, control_flow| {
        let Some((window, folder)) = &place else {
            return;
        };
        let outcome = match event {
            Event::NewEvents(StartCause::Init) => match Page::new(window, folder, &proxy) {
                Ok(opened) => {
                    page = Some(opened);
                    None
                }
                Err(reason) => Some(Err(reason)),
            },
            Event::UserEvent(outcome) => Some(outcome.and_then(|()| platform::page_is_guarded())),
            _ if Instant::now() >= deadline => Some(Err("the page did not open in time".into())),
            _ => None,
        };
        *control_flow = match outcome {
            None => ControlFlow::WaitUntil(deadline),
            Some(outcome) => {
                drop(page.take());
                drop(place.take());
                let works = answer(
                    outcome
                        .as_ref()
                        .map(|()| engine.as_str())
                        .map_err(String::as_str),
                );
                ControlFlow::ExitWithCode(i32::from(!works))
            }
        };
    })
}

/// Ответ один — первый; возвращает, годится ли программа по нему.
fn answer(outcome: Result<&str, &str>) -> bool {
    static ANSWER: OnceLock<bool> = OnceLock::new();
    *ANSWER.get_or_init(|| {
        print(outcome);
        outcome.is_ok()
    })
}

fn print(outcome: Result<&str, &str>) {
    let (key, value) = match outcome {
        Ok(engine) => ("engine", engine),
        Err(reason) => ("reason", reason),
    };
    let reply = json!({
        "ok": outcome.is_ok(),
        "version": env!("CARGO_PKG_VERSION"),
        "protocol": PROTOCOL,
        key: value,
    });
    // Читать ответ некому — остаётся код выхода.
    drop(io::stdout().write_all(format!("{reply}\n").as_bytes()));
}

struct Page {
    _webview: WebView,
    _keeper: platform::PageKeeper,
    /// WebView требует, чтобы его хранилище жило не меньше него.
    _context: WebContext,
}

impl Page {
    /// Строится так же, как страница окна (`page`), но ничего после себя не оставляет.
    fn new(
        window: &Window,
        folder: &Folder,
        proxy: &EventLoopProxy<Outcome>,
    ) -> Result<Self, String> {
        let send = |proxy: &EventLoopProxy<Outcome>| {
            let proxy = proxy.clone();
            // Цикл событий закрывается только вместе с программой.
            move |outcome| drop(proxy.send_event(outcome))
        };
        let hooks = Hooks {
            event: Rc::new({
                let send = send(proxy);
                move |event| {
                    if let PageEvent::Crashed { reason } = event {
                        send(Err(format!("the page crashed: {reason}")));
                    }
                }
            }),
            confirm: Rc::new(|_| false),
        };
        let mut context = WebContext::new(Some(folder.0.clone()));
        let builder = WebViewBuilder::new_with_web_context(&mut context)
            .with_incognito(true)
            .with_document_title_changed_handler({
                let send = send(proxy);
                move |title| {
                    if title == WORKS {
                        send(Ok(()));
                    }
                }
            })
            .with_html(format!("<script>document.title = '{WORKS}'</script>"));
        let builder = platform::tune(builder, "", &hooks);
        let webview =
            platform::build(builder, window).map_err(|error| format!("WebView: {error}"))?;
        let keeper = platform::adopt(&webview, hooks)?;
        Ok(Self {
            _webview: webview,
            _keeper: keeper,
            _context: context,
        })
    }
}

/// Временная папка движка: WebView2 без неё писал бы рядом с программой.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Result<Self, String> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |now| now.as_nanos());
        let path =
            std::env::temp_dir().join(format!("liver-shell-check-{}-{now}", std::process::id()));
        fs::create_dir(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        Ok(Self(path))
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        // Процессы WebView2 отпускают файлы чуть позже, чем исчезает страница.
        for _ in 0..50 {
            match fs::remove_dir_all(&self.0) {
                Err(error) if error.kind() != ErrorKind::NotFound => {
                    thread::sleep(Duration::from_millis(100));
                }
                _ => return,
            }
        }
        log::line(format_args!("{} is left behind", self.0.display()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_folder_goes_away_with_its_owner() {
        let folder = Folder::new().unwrap();
        let path = folder.0.clone();
        fs::write(path.join("file"), "x").unwrap();
        drop(folder);
        assert!(!path.exists());
    }
}
