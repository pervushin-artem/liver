//! Окно, значок в трее и страница: состояние и обработка событий. Решения — ответы Node
//! (`reply::Action`), здесь только их исполнение.

use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tao::dpi::LogicalSize;
use tao::event::{Event as LoopEvent, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop, EventLoopProxy};
use tao::window::{Window, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent};
use tray_icon::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

use crate::access::Access;
use crate::host::{self, Guard, Host};
use crate::page::{Hooks, Page, PageEvent, Place};
use crate::reply::{Action, Question, Reply, Start, Ui};
use crate::report::Report;
use crate::watch::Watch;
use crate::{menus, platform};

/// Страница не открылась за этот срок — ошибка с кнопкой «Попробовать снова».
const LOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// Вопросов о переходах одновременно: страница, которая просит без остановки, не плодит процессы.
const MAX_NAVIGATIONS: usize = 4;

#[derive(Debug)]
pub enum Event {
    /// Пункт меню или команда второго запуска.
    Command(String),
    Page(PageEvent),
    /// Ответ Node на вопрос.
    Reply(Asked, Result<Reply, String>),
    /// Сервер панели не ответил.
    Silence,
}

/// На какой вопрос ответ.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    Login,
    Navigation,
    Failure,
    Title(String),
    Uninstall,
    /// Сторож сервера и его номер: ответ прежнего сторожа ничего не значит.
    Guard(u64),
}

pub struct App {
    proxy: EventLoopProxy<Event>,
    host: Host,
    report: Report,
    start: Start,
    ui: Box<Ui>,
    window: Window,
    tray: Option<TrayIcon>,
    /// Меню на экране живёт, пока не открыто следующее.
    context_menu: Option<Menu>,
    page: Option<Page>,
    /// Где человек был на отпущенной странице.
    place: Option<Place>,
    /// Когда отпустить страницу окна, убранного в трей.
    release_at: Option<Instant>,
    /// «Пауза агентов…» выбрана, пока страницы нет: открыть, когда появится.
    pause_asked: bool,
    access: Rc<Access>,
    hooks: Hooks,
    watch: Watch,
    guard: Option<Guard>,
    guards: u64,
    /// Человек открыл окно (а не держит программу значком).
    wanted: bool,
    /// Что о видимости уже знают страница и сторож.
    on_screen: bool,
    /// Идёт вход: от вопроса Node до открытой страницы.
    loading: bool,
    /// Открыта страница панели (а не своя и не пустота).
    ready: bool,
    deadline: Option<Instant>,
    last_login: Option<Instant>,
    last_revive: Option<Instant>,
    navigations: usize,
    page_title: String,
    exiting: bool,
}

impl App {
    pub fn new(
        event_loop: &EventLoop<Event>,
        proxy: EventLoopProxy<Event>,
        host: Host,
        start: Start,
        ui: Box<Ui>,
        hidden: bool,
        report: Report,
    ) -> Result<Self, String> {
        let window = WindowBuilder::new()
            .with_title(&ui.title)
            .with_inner_size(LogicalSize::new(start.window.width, start.window.height))
            .with_min_inner_size(LogicalSize::new(
                start.window.min_width,
                start.window.min_height,
            ))
            .with_background_color(start.window.background())
            .with_window_icon(Some(menus::window_icon()?))
            .with_visible(false)
            .build(event_loop)
            .map_err(|error| format!("window: {error}"))?;
        let send = |proxy: &EventLoopProxy<Event>| {
            let proxy = proxy.clone();
            // Цикл событий закрывается только вместе с программой.
            move |event| drop(proxy.send_event(event))
        };
        MenuEvent::set_event_handler(Some(Arc::new({
            let send = send(&proxy);
            move |event: MenuEvent| send(Event::Command(event.id().as_ref().to_owned()))
        })));
        TrayIconEvent::set_event_handler(Some({
            let send = send(&proxy);
            move |event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    send(Event::Command("open".into()));
                }
            }
        }));
        let hooks = Hooks {
            event: Rc::new({
                let send = send(&proxy);
                move |event| send(Event::Page(event))
            }),
            confirm: Rc::new({
                let (labels, unattended) = (ui.dialog.clone(), report.active());
                move |text| {
                    // У проверочной копии за экраном никого нет.
                    unattended || platform::confirm(text, "", [&labels.ok, &labels.cancel])
                }
            }),
        };
        let watch = Watch::new(start.watch, {
            let send = send(&proxy);
            move || send(Event::Silence)
        });
        let access = Rc::new(Access::new(start.control_paths.clone()));
        Ok(Self {
            proxy,
            host,
            report,
            start,
            ui,
            window,
            tray: None,
            context_menu: None,
            page: None,
            place: None,
            release_at: None,
            pause_asked: false,
            access,
            hooks,
            watch,
            guard: None,
            guards: 0,
            wanted: !hidden,
            on_screen: false,
            loading: false,
            ready: false,
            deadline: None,
            last_login: None,
            last_revive: None,
            navigations: 0,
            page_title: String::new(),
            exiting: false,
        })
    }

    pub fn handle(&mut self, event: LoopEvent<Event>, control_flow: &mut ControlFlow) {
        match event {
            // Значок и строку меню macOS принимает только от запущенного цикла событий.
            LoopEvent::NewEvents(StartCause::Init) => {
                self.build_tray();
                self.refresh_menus();
                self.login();
            }
            LoopEvent::UserEvent(event) => self.on_event(event),
            LoopEvent::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => self.hide(),
            // Значок в Dock.
            LoopEvent::Reopen { .. } => self.show(),
            _ => {}
        }
        if self
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            self.failed("load", "timeout");
        }
        if self.release_at.is_some_and(|at| Instant::now() >= at) {
            self.release();
        }
        self.tell_visibility();
        *control_flow = match [self.deadline, self.release_at].into_iter().flatten().min() {
            _ if self.exiting => ControlFlow::Exit,
            Some(moment) => ControlFlow::WaitUntil(moment),
            None => ControlFlow::Wait,
        };
    }

    fn on_event(&mut self, event: Event) {
        match event {
            Event::Command(command) => self.command(&command),
            Event::Page(event) => self.on_page(event),
            Event::Reply(asked, reply) => self.on_reply(asked, reply),
            Event::Silence => self.on_silence(),
        }
    }

    fn command(&mut self, command: &str) {
        self.report
            .note(&json!({ "event": "command", "command": command }));
        match command {
            "open" => self.show(),
            // «Обновить окно» и второй запуск: показать и войти по свежей ссылке.
            "reload" => {
                self.show();
                self.login();
            }
            // Второй запуск значком: окно не показывать, сервер поднять.
            "login" => self.login(),
            "pause" => {
                self.show();
                self.pause_asked = true;
                self.open_pause();
            }
            "quit" => self.exiting = true,
            "uninstall" => {
                let Question {
                    title,
                    detail,
                    ok,
                    cancel,
                } = &self.ui.uninstall;
                if platform::confirm(title, detail, [ok, cancel]) {
                    self.ask("uninstall", Asked::Uninstall, json!({}));
                }
            }
            // То, что человек делает мышью с рамкой окна: проверкам рамка недоступна.
            "close" if self.report.active() => self.hide(),
            "minimize" if self.report.active() => self.window.set_minimized(true),
            other => eprintln!("liver-shell: unknown command {other:?}"),
        }
    }

    fn on_page(&mut self, event: PageEvent) {
        // Последние слова отпущенной страницы.
        if self.page.is_none() {
            return;
        }
        match event {
            PageEvent::Ready { url } => {
                let address = url.split(['?', '#']).next().unwrap_or_default();
                self.report
                    .note(&json!({ "event": "load", "url": address }));
                self.ready = true;
                self.loaded();
                self.last_login = Some(Instant::now());
                self.open_pause();
            }
            // Пока страница отвечала, окно могли открыть или начать вход.
            PageEvent::Rest { held, place } if !self.wanted && self.ready && !self.loading => {
                if held.is_empty() {
                    self.drop_page(place);
                } else {
                    self.report.note(&json!({ "event": "held", "by": held }));
                }
            }
            PageEvent::Rest { .. } => {}
            PageEvent::OwnPageReady => {
                if !self.loading {
                    self.report
                        .note(&json!({ "event": "load", "url": "data:" }));
                    self.loaded();
                }
            }
            PageEvent::Menu { editable, selected } => {
                let items = &self.ui.context[usize::from(editable) * 2 + usize::from(selected)];
                match menus::menu(items) {
                    Ok(menu) => {
                        let menu = self.context_menu.insert(menu);
                        // Меню остановило бы проверочную копию до щелчка, которого не будет.
                        if self.report.active() {
                            self.report.note(&json!({ "event": "menu", "editable": editable, "selected": selected }));
                        } else {
                            platform::show_context_menu(menu, &self.window);
                        }
                    }
                    Err(error) => eprintln!("liver-shell: menu: {error}"),
                }
            }
            PageEvent::Title(title) => {
                if self.ready || self.loading {
                    self.page_title.clone_from(&title);
                    self.ask(
                        "title",
                        Asked::Title(title.clone()),
                        json!({ "title": title }),
                    );
                }
            }
            PageEvent::Refused { url } => {
                self.report.note(&json!({ "event": "refused", "url": url }));
                if self.navigations < MAX_NAVIGATIONS {
                    self.navigations += 1;
                    // Пока идёт вход, просьба прежней страницы войти — не новая.
                    let since_login = if self.loading {
                        None
                    } else {
                        millis_since(self.last_login)
                    };
                    self.ask("navigate", Asked::Navigation, json!({ "url": url, "origin": self.access.origin(), "sinceLoginMs": since_login }));
                }
            }
            PageEvent::Crashed { reason } => {
                // Упавший WebView может быть мёртв целиком — страницу ошибки покажет новый.
                self.page = None;
                self.failed("crash", &reason);
            }
        }
    }

    fn on_reply(&mut self, asked: Asked, reply: Result<Reply, String>) {
        match &asked {
            Asked::Navigation => self.navigations -= 1,
            Asked::Title(title) if *title != self.page_title => return,
            Asked::Guard(number) if *number != self.guards || self.guard.take().is_none() => return,
            _ => {}
        }
        let reply = match reply {
            Ok(reply) => reply,
            Err(error) => return self.node_failed(&asked, &error),
        };
        if let Some(ui) = reply.ui {
            self.ui = ui;
            self.refresh_menus();
        }
        match reply.action {
            Action::Load { url, origin } => self.open_panel(&url, &origin),
            Action::Page { html, message } => self.open_own(&html, &message),
            Action::Login => {
                if matches!(asked, Asked::Guard(_)) {
                    self.report.note(&json!({ "event": "server-gone" }));
                    self.last_revive = Some(Instant::now());
                }
                self.login();
            }
            Action::Title { title } => {
                self.report
                    .note(&json!({ "event": "title", "title": title }));
                self.window.set_title(&title);
            }
            Action::Quit => self.exiting = true,
            // Сторож дождался ответа сервера — следить дальше самим.
            Action::None if matches!(asked, Asked::Guard(_)) => self.follow(),
            Action::None => {}
            Action::Exit | Action::Open(_) => {
                eprintln!("liver-shell: unexpected answer to {asked:?}")
            }
        }
    }

    /// Node не запустился или ответил непонятно. Без него нет ни входа, ни страницы ошибки —
    /// тогда об этом говорит окно системы; остальное переживётся.
    fn node_failed(&mut self, asked: &Asked, error: &str) {
        eprintln!("liver-shell: {error}");
        self.report
            .note(&json!({ "event": "error", "message": error }));
        // Сервер мог подняться и без нас — следить за ним снова.
        if matches!(asked, Asked::Guard(_) | Asked::Login) {
            self.follow();
        }
        if matches!(asked, Asked::Login | Asked::Failure) {
            self.loaded();
            if !self.report.active() {
                platform::alert(&host::broken_text(error));
            }
        }
    }

    /// Войти в панель по свежей ссылке. Повторная просьба, пока идёт вход, — тот же вход.
    fn login(&mut self) {
        if self.loading {
            return;
        }
        self.loading = true;
        self.guard = None;
        self.watch.follow(None);
        self.ask("login", Asked::Login, json!({}));
        // WebView строится, пока Node достаёт ссылку. Не построился — скажет open_panel.
        if self.wanted {
            log("WebView", self.ensure_page().map(|_| ()));
        }
    }

    fn open_panel(&mut self, url: &str, origin: &str) {
        self.access.open_panel(origin);
        self.follow();
        // Запуск значком: сервер поднят, страницы нет, пока окно не открыли; ссылка — одноразовая.
        if self.page.is_none() && !self.wanted {
            self.loading = false;
            return;
        }
        self.report.note(&json!({ "event": "login" }));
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
            return;
        }
        let opened = self.ensure_page().and_then(|page| page.open_own(html));
        self.page_result(opened);
    }

    /// WebView не создался или не принял страницу: показать ошибку внутри него нельзя.
    fn page_result(&mut self, opened: Result<(), String>) {
        let Err(error) = opened else { return };
        self.loading = false;
        self.deadline = None;
        self.page = None;
        self.report
            .note(&json!({ "event": "error", "message": error }));
        eprintln!("liver-shell: {error}");
        if !self.report.active() {
            platform::alert(&host::broken_text(&error));
        }
    }

    fn ensure_page(&mut self) -> Result<&Page, String> {
        if self.page.is_none() {
            let page = Page::new(
                &self.window,
                &self.start,
                self.access.clone(),
                &self.hooks,
                self.place.as_ref(),
            )?;
            self.place = None;
            // Новый WebView видим; скрытому окну об этом надо сказать заново.
            self.on_screen = true;
            self.page = Some(page);
        }
        self.page.as_ref().ok_or_else(|| "no page".into())
    }

    /// Страница (панели или своя) на месте: вход закончен, окно можно показать.
    fn loaded(&mut self) {
        self.loading = false;
        self.deadline = None;
        if self.wanted && !self.window.is_visible() {
            self.reveal();
        }
    }

    fn failed(&mut self, kind: &str, reason: &str) {
        self.loading = false;
        self.ready = false;
        self.deadline = None;
        self.ask(
            "failed",
            Asked::Failure,
            json!({ "kind": kind, "reason": reason }),
        );
    }

    fn show(&mut self) {
        self.wanted = true;
        self.release_at = None;
        self.reveal();
        if self.page.is_none() {
            self.login();
        }
    }

    fn reveal(&self) {
        if !self.report.may_show() {
            return;
        }
        if self.window.is_minimized() {
            self.window.set_minimized(false);
        }
        self.window.set_visible(true);
        self.window.set_focus();
    }

    /// Закрытое окно живёт значком, пока программу не закроют из меню.
    fn hide(&mut self) {
        self.wanted = false;
        self.window.set_visible(false);
        self.release_at = Some(self.release_time());
    }

    fn release_time(&self) -> Instant {
        Instant::now() + Duration::from_millis(self.start.release_after_ms)
    }

    /// Окно пролежало в трее свой срок: отпустить страницу, если с ней ничего не потеряется.
    /// Свёрнутое окно не в счёт: оно на панели задач, и его ждут сразу и таким, как было.
    fn release(&mut self) {
        // Занято — спросить ещё раз через тот же срок.
        self.release_at = self.page.is_some().then(|| self.release_time());
        if self.loading {
            return;
        }
        if !self.ready {
            // Страница ошибки: терять на ней нечего.
            self.drop_page(None);
        } else if let Some(page) = &self.page {
            log("rest", page.ask_rest());
        }
    }

    fn drop_page(&mut self, place: Option<Place>) {
        self.page = None;
        platform::page_dropped();
        self.ready = false;
        self.release_at = None;
        self.place = place;
        self.report.note(&json!({ "event": "released" }));
    }

    /// Открыть окно паузы — оно на странице панели.
    fn open_pause(&mut self) {
        if let (true, true, Some(page)) = (self.pause_asked, self.ready, &self.page) {
            log("pause", page.run(&self.start.pause_script));
            self.pause_asked = false;
        }
    }

    /// Сказать странице и сторожам, видно ли окно, — когда это изменилось.
    fn tell_visibility(&mut self) {
        let on_screen = self.wanted && !self.window.is_minimized();
        if on_screen == self.on_screen {
            return;
        }
        self.on_screen = on_screen;
        self.watch.shown(on_screen);
        if let Some(guard) = &mut self.guard {
            guard.shown(on_screen);
        }
        if let Some(page) = &self.page {
            log("visibility", page.set_visible(on_screen));
        }
    }

    fn on_silence(&mut self) {
        let Some(origin) = self.access.origin() else {
            return;
        };
        if self.loading || self.guard.is_some() {
            return;
        }
        self.guards += 1;
        let (asked, proxy) = (Asked::Guard(self.guards), self.proxy.clone());
        let input = json!({ "origin": origin, "shown": self.on_screen, "sinceReviveMs": millis_since(self.last_revive) });
        match self.host.guard(&input, move |reply| {
            drop(proxy.send_event(Event::Reply(asked, reply)))
        }) {
            Ok(guard) => self.guard = Some(guard),
            Err(error) => {
                eprintln!("liver-shell: guard: {error}");
                self.follow();
            }
        }
    }

    fn follow(&self) {
        self.watch.follow(self.access.origin().as_deref());
    }

    fn ask(&self, question: &'static str, asked: Asked, input: Value) {
        let proxy = self.proxy.clone();
        self.host.ask_later(question, input, move |reply| {
            drop(proxy.send_event(Event::Reply(asked, reply)))
        });
    }

    /// Без значка (на Linux его может не принять рабочий стол) программа работает: окно
    /// возвращает второй запуск.
    fn build_tray(&mut self) {
        let tray = menus::tray_icon().and_then(|icon| {
            TrayIconBuilder::new()
                .with_icon(icon)
                .with_menu_on_left_click(false)
                .build()
                .map_err(|error| error.to_string())
        });
        match tray {
            Ok(tray) => self.tray = Some(tray),
            Err(error) => {
                self.report
                    .note(&json!({ "event": "no-tray", "message": error }));
                eprintln!("liver-shell: tray: {error}");
            }
        }
    }

    fn refresh_menus(&self) {
        if let Some(tray) = &self.tray {
            log(
                "tray",
                tray.set_tooltip(Some(&self.ui.tooltip))
                    .map_err(|error| error.to_string()),
            );
            log(
                "tray",
                menus::menu(&self.ui.tray).map(|menu| tray.set_menu(Some(Box::new(menu)))),
            );
        }
        if let Some(columns) = &self.ui.app_menu {
            log(
                "menu bar",
                menus::bar(columns).map(|bar| platform::set_app_menu(&bar)),
            );
        }
    }
}

fn millis_since(moment: Option<Instant>) -> Option<u64> {
    moment.map(|moment| u64::try_from(moment.elapsed().as_millis()).unwrap_or(u64::MAX))
}

fn log(what: &str, result: Result<(), String>) {
    if let Err(error) = result {
        eprintln!("liver-shell: {what}: {error}");
    }
}
