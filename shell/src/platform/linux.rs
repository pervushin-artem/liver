//! Linux: GTK 3 и WebKitGTK.

use std::io::ErrorKind;
use std::path::Path;
use std::process::Command;
use std::{fs, process};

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
/// Переменная WebKitGTK: процесс страницы — в песочнице. Вызов set_sandbox_enabled годится только до первой страницы,
/// а хранилище WebKit до неё wry не отдаёт.
const SANDBOX: &str = "WEBKIT_FORCE_SANDBOX";
/// Она же, но наоборот: выключает песочницу, что бы ни просила программа.
const NO_SANDBOX: &str = "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS";
/// Чем WebKitGTK строит песочницу: пути, с которыми его собирают дистрибутивы. Нет их — WebKitGTK роняет программу.
const SANDBOX_TOOLS: [&str; 2] = ["/usr/bin/bwrap", "/usr/bin/xdg-dbus-proxy"];
/// С этих слов начинается причина, по которой песочницы нет: их ждёт console-core/window-shell.mjs.
const UNGUARDED: &str = "no page sandbox";
/// Сколько раз перечитать список детей, если потоки завершаются на ходу.
const REREADS: usize = 5;

/// Панель — текст и кнопки: рисовать их видеокартой незачем, а её библиотеки стоят в WebKitGTK
/// больше памяти, чем сама страница. Настройкой страницы это поздно: окно уже их загрузило.
pub fn prepare() {
    // SAFETY: зовётся первым делом в main, других потоков ещё нет.
    unsafe {
        std::env::set_var(NO_GPU, "1");
        std::env::set_var(SANDBOX, "1");
        std::env::remove_var(NO_SANDBOX);
    }
    // Имя, по которому рабочий стол (X11 и Wayland) находит liver.desktop: название и значок окна — оттуда.
    gtk::glib::set_prgname(Some("liver"));
}

/// Без экрана (вход по ssh) цикл событий уронил бы программу без объяснений, без песочницы — WebKitGTK.
pub fn connect() -> Result<(), String> {
    gtk::init().map_err(|error| format!("no display: {error}"))?;
    sandbox_works().map_err(|error| format!("{UNGUARDED}: {error}"))
}

/// Пустит ли система в песочницу: Ubuntu 24.04 без профиля AppArmor не пускает, контейнер — тоже. Проверка — та же,
/// что делает сам WebKitGTK в контейнере.
fn sandbox_works() -> Result<(), String> {
    if let Some(tool) = SANDBOX_TOOLS.iter().find(|tool| !Path::new(tool).exists()) {
        return Err(format!("{tool} is missing"));
    }
    let output = Command::new(SANDBOX_TOOLS[0])
        .args(["--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev"])
        .args(["--unshare-all", "true"])
        .output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    Err(format!("{}: {}", output.status, said.trim()))
}

/// В песочнице ли процесс открытой страницы: там он — потомок bwrap, а без неё — ребёнок самой программы.
pub fn page_is_guarded() -> Result<(), String> {
    let bare = children()
        .map_err(|error| format!("{UNGUARDED}: cannot tell: {error}"))?
        .iter()
        .filter_map(|pid| fs::read_to_string(format!("/proc/{pid}/comm")).ok())
        // Ядро хранит первые 15 знаков имени.
        .any(|name| name.starts_with("WebKitWebProces"));
    if bare {
        return Err(format!("{UNGUARDED}: WebKitGTK did not use it"));
    }
    Ok(())
}

/// Дети этой программы: каждого помнит поток, который его запустил. Поток завершился, пока список читали, — его детей
/// помнит уже другой, возможно прочитанный: список читается снова, но не без конца.
fn children() -> std::io::Result<Vec<String>> {
    let mut found = Vec::new();
    for _ in 0..REREADS {
        found.clear();
        let mut whole = true;
        for thread in fs::read_dir(format!("/proc/{}/task", process::id()))? {
            match fs::read_to_string(thread?.path().join("children")) {
                Ok(list) => found.extend(list.split_whitespace().map(str::to_owned)),
                Err(error) if is_gone(&error) => whole = false,
                Err(error) => return Err(error),
            }
        }
        if whole {
            break;
        }
    }
    Ok(found)
}

/// Потока уже нет: файла нет или он открылся раньше, чем поток завершился (ESRCH).
fn is_gone(error: &std::io::Error) -> bool {
    error.kind() == ErrorKind::NotFound || error.raw_os_error() == Some(libc::ESRCH)
}

/// Невидимое окно здесь и так ничего не показывает.
pub fn stay_behind<T>(_event_loop: &mut EventLoop<T>) {}

/// Через Node окружение дошло бы до сервера панели, а от него — до агентов и их программ.
pub fn prepare_child(command: &mut Command) {
    command.env_remove(NO_GPU).env_remove(SANDBOX);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn children_are_found_while_threads_come_and_go() {
        let mut child = Command::new("sleep").arg("60").spawn().unwrap();
        let busy = std::thread::spawn(|| {
            for _ in 0..3000 {
                std::thread::spawn(|| {}).join().unwrap();
            }
        });
        while !busy.is_finished() {
            assert!(children().unwrap().contains(&child.id().to_string()));
        }
        busy.join().unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
    }
}
