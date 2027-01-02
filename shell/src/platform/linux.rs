//! Linux: GTK 3 и WebKitGTK.

use std::process::Command;

use gtk::prelude::*;
use tao::event_loop::EventLoop;
use tao::platform::unix::WindowExtUnix;
use tao::window::Window;
use tray_icon::menu::{ContextMenu, Menu};
use webkit2gtk::{CacheModel, WebContextExt, WebProcessTerminationReason, WebViewExt};
use wry::{WebView, WebViewBuilder, WebViewBuilderExtUnix, WebViewExtUnix};

use crate::log;
use crate::page::{Hooks, PageEvent};

/// Переменная WebKitGTK: страницу рисует процессор.
const NO_GPU: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";

/// Панель — текст и кнопки: рисовать их видеокартой незачем, а её библиотеки стоят в WebKitGTK
/// больше памяти, чем сама страница. Настройкой страницы это поздно: окно уже их загрузило.
pub fn prepare() {
    // SAFETY: зовётся первым делом в main, других потоков ещё нет.
    unsafe { std::env::set_var(NO_GPU, "1") };
    // Имя, по которому рабочий стол (X11 и Wayland) находит liver.desktop: название и значок окна — оттуда.
    gtk::glib::set_prgname(Some("liver"));
}

/// Без экрана (вход по ssh) цикл событий уронил бы программу без объяснений.
pub fn connect() -> Result<(), String> {
    gtk::init().map_err(|error| format!("no display: {error}"))
}

/// Невидимое окно здесь и так ничего не показывает.
pub fn stay_behind<T>(_event_loop: &mut EventLoop<T>) {}

/// Через Node окружение дошло бы до сервера панели, а от него — до агентов и их программ.
pub fn prepare_child(command: &mut Command) {
    command.env_remove(NO_GPU);
}

/// Держать здесь нечего.
pub struct PageKeeper;

pub fn tune<'a>(builder: WebViewBuilder<'a>, _store: &str, _hooks: &Hooks) -> WebViewBuilder<'a> {
    builder
}

/// Контейнер GTK, а не дескриптор окна: дескриптора у Wayland нет.
pub fn build(builder: WebViewBuilder, window: &Window) -> Result<WebView, String> {
    let container = window.default_vbox().ok_or("window has no container")?;
    builder
        .build_gtk(container)
        .map_err(|error| error.to_string())
}

pub fn adopt(webview: &WebView, hooks: Hooks) -> Result<PageKeeper, String> {
    // confirm() WebKitGTK показывает сам.
    let Hooks {
        event,
        confirm: _confirm,
    } = hooks;
    webview
        .webview()
        .connect_web_process_terminated(move |_, reason| {
            let reason = match reason {
                // Сняла сама программа (kill_page).
                WebProcessTerminationReason::TerminatedByApi => return,
                WebProcessTerminationReason::Crashed => "crashed",
                WebProcessTerminationReason::ExceededMemoryLimit => "out of memory",
                _ => "terminated",
            };
            event(PageEvent::Crashed {
                reason: reason.into(),
            });
        });
    // Одна страница, по которой не ходят «назад»: держать в памяти прошлые незачем.
    if let Some(context) = webview.webview().context() {
        context.set_cache_model(CacheModel::DocumentViewer);
    }
    Ok(PageKeeper)
}

/// Зависший процесс закрытия своей страницы не замечает и ест процессор, пока жива программа.
pub fn kill_page(webview: &WebView) {
    webview.webview().terminate_web_process();
}

/// WebKitGTK сам отпускает память скрытой страницы.
pub fn set_memory_low(_webview: &WebView, _low: bool) {}

/// glibc держит освобождённую страницей память у себя: вернуть системе.
pub fn page_dropped() {
    // SAFETY: malloc_trim можно звать в любой момент из любого потока.
    unsafe { libc::malloc_trim(0) };
}

pub fn show_context_menu(menu: &Menu, window: &Window) {
    menu.show_context_menu_for_gtk_window(window.gtk_window().upcast_ref(), None);
}

/// Строки меню у программ Linux нет.
pub fn set_app_menu(_bar: &Menu) {}

pub fn alert(text: &str) {
    if let Err(error) = gtk::init() {
        log::line(format_args!("{text}\n{error}"));
        return;
    }
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Error,
        gtk::ButtonsType::Close,
        text,
    );
    dialog.set_title("Liver");
    dialog.run();
    dialog.close();
}

pub fn confirm(title: &str, detail: &str, [ok, cancel]: [&str; 2]) -> bool {
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Warning,
        gtk::ButtonsType::None,
        title,
    );
    dialog.set_title("Liver");
    dialog.set_secondary_text(Some(detail));
    dialog.add_button(cancel, gtk::ResponseType::Cancel);
    dialog.add_button(ok, gtk::ResponseType::Ok);
    let answer = dialog.run();
    dialog.close();
    answer == gtk::ResponseType::Ok
}
