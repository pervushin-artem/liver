//! Всё, чем отличаются системы. У каждой свой файл с одним и тем же набором:
//!
//! - `run_tasks` — просят не окно, а задачи Планировщика заданий: код выхода (только Windows);
//! - `prepare` — до всего остального, пока поток один;
//! - `connect` — есть ли экран, на котором открывать окно: до цикла событий;
//! - `stay_behind` — программа без окна: не выходить вперёд и не показываться в Dock;
//! - `tune`, `build`, `adopt` — настроить построитель WebView, построить его в окне и добавить то,
//!   чего не даёт wry; `PageKeeper` — что при этом надо держать, пока жива страница;
//! - `set_memory_low` — страница скрыта: можно отдать память;
//! - `kill_page` — снять процесс зависшей страницы перед тем, как уничтожить WebView;
//! - `page_dropped` — WebView уничтожен: вернуть системе то, что после него осталось;
//! - `join_taskbar` — кто это окно на панели задач (только Windows);
//! - `show_context_menu`, `set_app_menu` — меню у курсора и строка меню программы;
//! - `alert`, `confirm` — окна системы: сообщение и вопрос «да или нет»;
//! - `prepare_child` — дочерняя программа: без окна консоли и без того, что поставил `prepare`;
//! - `bundled_node` — Node, принесённый с Liver, в папке программы (console-core/platform/bundled.mjs);
//! - `let_come_forward` — разрешить процессу вывести своё окно вперёд (второй запуск — первому);
//! - `on_terminate` — просьба системы завершиться — чистый выход: убрать этот файл;
//! - `create_private_file`, `append_private_file` — файл, который прочтёт только этот человек: новый
//!   или с дописыванием.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod tasks;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
pub use windows::*;
