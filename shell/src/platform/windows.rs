//! Windows: WebView2.

use std::fs::File;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Deserialize;
use tao::event_loop::EventLoop;
use tao::platform::windows::WindowExtWindows;
use tao::window::Window;
use tray_icon::menu::{ContextMenu, Menu};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
};
use webview2_com::ProcessFailedEventHandler;
use windows::Win32::Foundation::{HWND, PROPERTYKEY};
use windows::Win32::Storage::EnhancedStorage::{
    PKEY_AppUserModel_ID, PKEY_AppUserModel_RelaunchCommand,
    PKEY_AppUserModel_RelaunchDisplayNameResource, PKEY_AppUserModel_RelaunchIconResource,
};
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PVCHF_DEFAULT, PropVariantChangeType,
};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, IDOK, MB_ICONERROR, MB_ICONWARNING, MB_OK, MB_OKCANCEL,
    MB_SETFOREGROUND, MB_TASKMODAL, MessageBoxW,
};
use windows::core::{HSTRING, w};
use wry::{MemoryUsageLevel, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

use crate::log;
use crate::page::{Hooks, PageEvent};

pub use super::admin::run as run_job;

/// Готовить здесь нечего.
pub fn prepare() {}

/// Экран у программы на Windows есть всегда.
pub fn connect() -> Result<(), String> {
    Ok(())
}

/// Страницу WebView2 держит в песочнице сам.
pub fn page_is_guarded() -> Result<(), String> {
    Ok(())
}

/// Невидимое окно здесь и так ничего не показывает.
pub fn stay_behind<T>(_event_loop: &mut EventLoop<T>) {}

/// Держать здесь нечего.
pub struct PageKeeper;

pub fn tune<'a>(builder: WebViewBuilder<'a>, _store: &str, _hooks: &Hooks) -> WebViewBuilder<'a> {
    // Клавиши браузера (F5, Ctrl+P, F12) и его меню окну панели не нужны.
    builder
        .with_browser_accelerator_keys(false)
        .with_default_context_menus(false)
}

pub fn build(builder: WebViewBuilder, window: &Window) -> Result<WebView, String> {
    builder.build(window).map_err(|error| error.to_string())
}

pub fn adopt(webview: &WebView, hooks: Hooks) -> Result<PageKeeper, String> {
    // confirm() WebView2 показывает сам.
    let Hooks {
        event,
        confirm: _confirm,
    } = hooks;
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        if let Some(args) = args {
            // SAFETY: указатель — на живую местную переменную нужного типа.
            unsafe { args.ProcessFailedKind(&raw mut kind)? };
        }
        // Остальные процессы (видеокарта, звук) WebView2 поднимает сам.
        if [
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        ]
        .contains(&kind)
        {
            event(PageEvent::Crashed {
                reason: format!("WebView2 {}", kind.0),
            });
        }
        Ok(())
    }));
    let mut token = 0;
    // SAFETY: вызов COM в потоке окна; обработчик WebView2 держит сам.
    unsafe {
        webview
            .webview()
            .add_ProcessFailed(&handler, &raw mut token)
    }
    .map_err(|error| error.to_string())?;
    Ok(PageKeeper)
}

pub fn set_memory_low(webview: &WebView, low: bool) {
    let level = if low {
        MemoryUsageLevel::Low
    } else {
        MemoryUsageLevel::Normal
    };
    // Прежние версии WebView2 этого не умеют: память просто останется.
    if let Err(error) = webview.set_memory_usage_level(level) {
        log::line(format_args!("memory level: {error}"));
    }
}

/// Память страницы — в процессах движка, и они уже уходят.
pub fn page_dropped() {}

/// WebView2 снимает процесс и зависшей страницы вместе с WebView.
pub fn kill_page(_webview: &WebView) {}

/// По `id` панель задач ставит окно к ярлыку Liver, а закреплённое окно запускается `command`, а не файлом этой
/// программы: его путь меняется с каждым номером.
#[derive(Debug, Deserialize)]
pub struct Taskbar {
    id: String,
    command: String,
    name: String,
    icon: String,
}

/// Имя — последним: с ним панель задач читает остальное.
pub fn join_taskbar(window: &Window, taskbar: &Taskbar) -> Result<(), String> {
    let values = [
        (PKEY_AppUserModel_RelaunchCommand, &taskbar.command),
        (PKEY_AppUserModel_RelaunchDisplayNameResource, &taskbar.name),
        (PKEY_AppUserModel_RelaunchIconResource, &taskbar.icon),
        (PKEY_AppUserModel_ID, &taskbar.id),
    ];
    set_properties(HWND(window.hwnd() as _), &values).map_err(|error| error.to_string())
}

fn set_properties(window: HWND, values: &[(PROPERTYKEY, &String)]) -> windows::core::Result<()> {
    // SAFETY: дескриптор — живого окна этого же потока; значения живы до конца каждого вызова.
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreForWindow(window)?;
        for (key, text) in values {
            let mut value = PROPVARIANT::default();
            let text = PROPVARIANT::from(text.as_str());
            PropVariantChangeType(&raw mut value, &raw const text, PVCHF_DEFAULT, VT_LPWSTR)?;
            store.SetValue(key, &raw const value)?;
        }
    }
    Ok(())
}

pub fn show_context_menu(menu: &Menu, window: &Window) {
    // SAFETY: дескриптор — живого окна этого же потока.
    unsafe { menu.show_context_menu_for_hwnd(window.hwnd(), None) };
}

/// Строки меню у программы на Windows нет.
pub fn set_app_menu(_bar: &Menu) {}

pub fn alert(text: &str) {
    // SAFETY: обе строки живы до конца вызова, окна-владельца нет.
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(text),
            w!("Liver"),
            MB_OK | MB_ICONERROR | MB_SETFOREGROUND,
        )
    };
}

/// Кнопки подписывает сама Windows — своих слов это окно не принимает.
pub fn confirm(title: &str, detail: &str, _buttons: [&str; 2]) -> bool {
    // SAFETY: обе строки живы до конца вызова, окна-владельца нет.
    let answer = unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(format!("{title}\n\n{detail}")),
            w!("Liver"),
            MB_OKCANCEL | MB_ICONWARNING | MB_SETFOREGROUND | MB_TASKMODAL,
        )
    };
    answer == IDOK
}

/// Без окна консоли.
pub fn prepare_child(command: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

/// Вывести окно вперёд Windows даёт только программе, которую человек только что запустил, — это
/// вторая копия, и право она передаёт первой.
pub fn let_come_forward(pid: u32) {
    // SAFETY: функция принимает любой номер. Отказ (запустил не человек) — окно лишь мигнёт
    // в панели задач.
    drop(unsafe { AllowSetForegroundWindow(pid) });
}

/// О выключении и выходе из системы говорит цикл событий (`LoopDestroyed`), других просьб у Windows нет.
pub fn on_terminate(_file: &Path) {}

pub fn bundled_node(program: &Path) -> PathBuf {
    program.join("runtime").join("node").join("node.exe")
}

/// Папка профиля — в `%LOCALAPPDATA%`: её права уже только для этого человека.
pub fn create_private_file(path: &Path) -> std::io::Result<File> {
    File::create(path)
}

pub fn append_private_file(path: &Path) -> std::io::Result<File> {
    File::options().append(true).create(true).open(path)
}
