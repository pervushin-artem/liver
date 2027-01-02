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
use crate::host::{self, Host};
use crate::inquiry::{Inquiry, Why};
use crate::instance::Request;
use crate::mark::Failure;
use crate::page::{Hooks, Page, PageEvent, Place};
use crate::reply::{Action, Question, Reply, Start, Ui};
use crate::report::Report;
use crate::sentry::Sentry;
use crate::watch::Watch;
use crate::{dialog, handover, log, mark, menus, place, platform};

mod entry;

use entry::Arrival;

/// Страница не открылась за этот срок — ошибка с кнопкой «Попробовать снова», а не открылась и она — окна не будет.
const LOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// Вопросов о переходах одновременно: страница, которая просит без остановки, не плодит процессы.
const MAX_NAVIGATIONS: usize = 4;

#[derive(Debug)]
pub enum Event {
    /// Пункт меню.
    Command(String),
    /// Команда второго запуска.
    Request(Request),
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
    /// Страница ошибки и номер открытия, которое не удалось: к следующему она не относится.
    Failure(u64),
    Title(String),
    Uninstall,
    /// Окна не будет.
    Broken,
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
    /// Строка меню живёт, пока её держат: без неё на macOS нет и клавиш правки.
    menu_bar: Option<Menu>,
    page: Option<Page>,
    /// Где человек был на отпущенной странице.
    place: Option<Place>,
    /// Когда отпустить страницу окна, убранного в трей.
    release_at: Option<Instant>,
    inquiry: Inquiry,
    /// Что открыть, когда страница скажет, что на ней не закончено.
    arrival: Option<Arrival>,
    /// Человек согласился потерять незаконченное в этом входе.
    agreed: bool,
    /// «Пауза агентов…» выбрана, пока страницы нет: открыть, когда появится.
    pause_asked: bool,
    access: Rc<Access>,
    hooks: Hooks,
    sentry: Sentry,
    /// Человек открыл окно (а не держит программу значком).
    wanted: bool,
    /// Что о видимости уже сказано странице и сторожам; `None` — страница новая и не знает.
    told: Option<bool>,
    /// Идёт вход: от вопроса Node до открытой страницы.
    loading: bool,
    /// Номер открытия страницы.
    opening: u64,
    /// Открыта страница панели (а не своя и не пустота).
    ready: bool,
    /// Последняя страница, панели или своя, открылась: окно показывать умеет.
    works: bool,
    /// Окна не будет: почему. Дальше — только выход.
    broken: Option<Failure>,
    deadline: Option<Instant>,
    last_login: Option<Instant>,
    navigations: usize,
    page_title: String,
    /// Панель обновилась до другого протокола, и человеку это уже сказано.
    outdated: bool,
    /// Код выхода, когда пора.
    exit: Option<i32>,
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
        place::settle(&window, &start.window);
        if let Some(taskbar) = &start.taskbar {
            log("taskbar", platform::join_taskbar(&window, taskbar));
        }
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
                    unattended || dialog::confirm(text, "", [&labels.ok, &labels.cancel])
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
            menu_bar: None,
            page: None,
            place: None,
            release_at: None,
            inquiry: Inquiry::default(),
            arrival: None,
            agreed: false,
            pause_asked: false,
            access,
            hooks,
            sentry: Sentry::new(watch),
            wanted: !hidden,
            told: None,
            loading: false,
            opening: 0,
            ready: false,
            works: false,
            broken: None,
            deadline: None,
            last_login: None,
            navigations: 0,
            page_title: String::new(),
            outdated: false,
            exit: None,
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
            // Если зависла она сама, страницу ошибки в ней тоже не открыть.
            self.kill_page();
            self.failed("load", "timeout");
        }
        if self.release_at.is_some_and(|at| Instant::now() >= at) {
            self.release();
        }
        if self
            .sentry
            .follow_at()
            .is_some_and(|at| Instant::now() >= at)
        {
            self.follow();
        }
        if let Some(why) = self.inquiry.expired() {
            self.on_silent_page(why);
        }
        self.tell_visibility();
        let moments = [
            self.deadline,
            self.release_at,
            self.sentry.follow_at(),
            self.inquiry.until(),
        ];
        *control_flow = match (self.exit, moments.into_iter().flatten().min()) {
            (Some(code), _) => ControlFlow::ExitWithCode(code),
            (None, Some(moment)) => ControlFlow::WaitUntil(moment),
            (None, None) => ControlFlow::Wait,
        };
    }

    fn on_event(&mut self, event: Event) {
        match event {
            Event::Command(command) => self.command(&command),
            Event::Request(request) => self.command(&request.take()),
            Event::Page(event) => self.on_page(event),
            Event::Reply(asked, reply) => self.on_reply(asked, reply),
            Event::Silence => self.on_silence(),
        }
    }

    fn command(&mut self, command: &str) {
        self.report
            .note(&json!({ "event": "command", "command": command }));
        if self.broken.is_some() {
            return;
        }
        match command {
            "open" => self.show(),
            // «Обновить окно».
            "reload" => {
                self.show();
                self.enter(Why::Reload);
            }
            // Второй запуск: показать окно; страница, на которой ничего не начато, входит заново —
            // после перезапуска сервера прежний вход недействителен.
            "start" => {
                self.show();
                self.enter(Why::Revisit);
            }
            // Второй запуск значком: окно не показывать.
            "login" => self.enter(Why::Revisit),
            "pause" => {
                self.show();
                self.pause_asked = true;
                self.open_pause();
            }
            "quit" => self.exit = Some(0),
            "uninstall" => {
                let Question {
                    title,
                    detail,
                    ok,
                    cancel,
                } = &self.ui.uninstall;
                if dialog::confirm(title, detail, [ok, cancel]) {
                    self.ask("uninstall", Asked::Uninstall, json!({}));
                }
            }
            // То, что человек делает мышью с рамкой окна: проверкам рамка недоступна.
            "close" if self.report.active() => self.hide(),
            "minimize" if self.report.active() => self.window.set_minimized(true),
            // Поломки, которых проверке иначе не устроить: зависший цикл событий и WebView, который не строится.
            "hang" if self.report.active() => loop {
                std::thread::park();
            },
            "break" if self.report.active() => self.page_result(Err("test".into())),
            other => log::line(format_args!("unknown command {other:?}")),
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
                self.works = true;
                // Страница перечитывается и сама (web-panel/public/page-load.js) — это не вход.
                if self.loading {
                    self.last_login = Some(Instant::now());
                }
                self.loaded();
                self.open_pause();
            }
            PageEvent::Held {
                number,
                held,
                place,
            } => {
                // Ответ на прежний вопрос или после срока ничего не значит.
                if let Some(why) = self.inquiry.answered(number) {
                    self.on_held(why, &held, place);
                }
            }
            PageEvent::OwnPageReady => {
                if !self.loading {
                    self.report
                        .note(&json!({ "event": "load", "url": "data:" }));
                    self.works = true;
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
                    Err(error) => log::line(format_args!("menu: {error}")),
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
        if asked == Asked::Navigation {
            self.navigations -= 1;
        }
        if asked == Asked::Broken {
            return self.on_broken(reply);
        }
        if self.broken.is_some() {
            return;
        }
        // До остальных проверок: новость важна, даже если сам ответ уже не нужен.
        if let Ok(reply) = &reply
            && let Action::Mismatch { protocol } = reply.action
        {
            return self.on_mismatch(&asked, protocol);
        }
        match &asked {
            Asked::Title(title) if *title != self.page_title => return,
            Asked::Failure(opening) if *opening != self.opening => return,
            Asked::Guard(number) if !self.sentry.answered(*number) => return,
            _ => {}
        }
        let reply = match reply {
            Ok(reply) => reply,
            Err(error) => return self.node_failed(&asked, &error),
        };
        if matches!(asked, Asked::Guard(_)) {
            self.sentry.works();
        }
        if let Some(ui) = reply.ui {
            self.ui = ui;
            self.refresh_menus();
        }
        match reply.action {
            Action::Load { url, origin } => self.arrive(Arrival::Panel { url, origin }),
            Action::Page { html, message } => self.arrive(Arrival::Own { html, message }),
            Action::Login => {
                if matches!(asked, Asked::Guard(_)) {
                    self.report.note(&json!({ "event": "server-gone" }));
                    self.sentry.revived();
                }
                self.login();
            }
            Action::Title { title } => {
                self.report
                    .note(&json!({ "event": "title", "title": title }));
                self.window.set_title(&title);
            }
            Action::Quit => self.exit = Some(0),
            // Сторож дождался ответа сервера — следить дальше самим.
            Action::None if matches!(asked, Asked::Guard(_)) => self.follow(),
            Action::None => {}
            Action::Exit | Action::Open(_) | Action::Mismatch { .. } => {
                log::line(format_args!("unexpected answer to {asked:?}"))
            }
        }
    }

    /// Панель обновилась до другого протокола: ни на один вопрос ответа больше не будет. Открытая
    /// страница работает, а человеку — один раз — что делать.
    fn on_mismatch(&mut self, asked: &Asked, panel: u32) {
        // Сторож ответил бы то же.
        self.sentry.rest();
        if matches!(asked, Asked::Login | Asked::Failure(_)) {
            self.loaded();
        }
        if std::mem::replace(&mut self.outdated, true) {
            return;
        }
        log::line(host::mismatch(panel));
        self.report
            .note(&json!({ "event": "mismatch", "protocol": panel }));
        if !self.report.active() {
            dialog::notice(&host::outdated_text());
        }
    }

    /// Node не запустился или ответил непонятно. Без него нет ни входа, ни страницы ошибки: показывать нечего — окна
    /// не будет, а открытая страница остаётся, и о беде говорит окно системы. Остальное переживётся.
    fn node_failed(&mut self, asked: &Asked, error: &str) {
        log::line(error);
        self.report
            .note(&json!({ "event": "error", "message": error }));
        // Сервер мог подняться и без нас — следить за ним снова.
        match asked {
            Asked::Guard(_) => self.sentry.follow_later(),
            Asked::Login => self.follow(),
            _ => {}
        }
        if matches!(asked, Asked::Login | Asked::Failure(_)) {
            if !self.ready {
                return self.give_up(error, false);
            }
            self.loaded();
            if !self.report.active() {
                dialog::notice(&host::broken_text(error));
            }
        }
    }

    /// WebView не создался или не принял страницу: показать ошибку внутри него нельзя.
    fn page_result(&mut self, opened: Result<(), String>) {
        if let Err(error) = opened {
            self.report
                .note(&json!({ "event": "error", "message": error }));
            self.give_up(&error, false);
        }
    }

    /// Показать нечего и нечем: программа завершается, а Node запоминает причину и открывает прежнее окно.
    fn give_up(&mut self, reason: &str, silent: bool) {
        if self.broken.is_some() {
            return;
        }
        log::line(reason);
        self.loading = false;
        self.ready = false;
        self.deadline = None;
        self.release_at = None;
        self.page = None;
        self.sentry.rest();
        let hidden = !self.wanted;
        self.broken = Some(Failure {
            reason: reason.to_owned(),
            silent,
        });
        self.ask(
            "broken",
            Asked::Broken,
            json!({ "reason": reason, "silent": silent, "hidden": hidden }),
        );
    }

    fn on_broken(&mut self, reply: Result<Reply, String>) {
        if let Ok(Reply {
            action: Action::Quit,
            ..
        }) = reply
        {
            self.exit = Some(0);
            return;
        }
        // Node открыть прежнее окно не смог: причину прочтёт следующее открытие, а человеку сказать некому, кроме нас.
        if let Some(failure) = &self.broken {
            mark::fail(failure);
            if !self.report.active() && !handover::waiting() {
                platform::alert(&host::broken_text(&failure.reason));
            }
        }
        self.exit = Some(1);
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
            self.told = None;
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
        handover::shown();
    }

    /// Страница не открылась или упала. Подряд второй раз или с самого начала — значит, этому окну не показать и
    /// страницы ошибки.
    fn failed(&mut self, kind: &str, reason: &str) {
        if !std::mem::replace(&mut self.works, false) {
            return self.give_up(&format!("page {kind}: {reason}"), kind == "load");
        }
        self.loading = false;
        self.ready = false;
        self.deadline = None;
        self.ask(
            "failed",
            Asked::Failure(self.opening),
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
        if !place::is_reachable(&self.window) {
            place::settle(&self.window, &self.start.window);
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
        // Просьбу человека, на которую страница ещё отвечает, не перебивать.
        if self.loading || self.inquiry.is_urgent() {
            return;
        }
        if !self.ready {
            // Страница ошибки: терять на ней нечего.
            self.drop_page(None);
        } else {
            self.inquire(Why::Release);
        }
    }

    /// Закрыть страницу, которая не отвечает: сама она не уйдёт.
    fn kill_page(&mut self) {
        if let Some(page) = &self.page {
            page.kill();
        }
        self.drop_page(None);
    }

    fn drop_page(&mut self, place: Option<Place>) {
        self.page = None;
        platform::page_dropped();
        self.ready = false;
        self.deadline = None;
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

    fn on_screen(&self) -> bool {
        self.wanted && !self.window.is_minimized()
    }

    /// Сказать странице и сторожам, видно ли окно, — когда это изменилось.
    fn tell_visibility(&mut self) {
        let on_screen = self.on_screen();
        if self.told == Some(on_screen) {
            return;
        }
        self.told = Some(on_screen);
        self.sentry.shown(on_screen);
        if let Some(page) = &self.page {
            log("visibility", page.set_visible(on_screen));
        }
    }

    fn on_silence(&mut self) {
        let Some(origin) = self.access.origin() else {
            return;
        };
        if self.sentry.is_guarding() {
            return;
        }
        if self.loading {
            // Страница ещё открывается: сторож сервера сам не повторит, а сказать должен и после.
            self.follow();
            return;
        }
        let (shown, proxy) = (self.on_screen(), self.proxy.clone());
        let answer = move |number, reply| {
            drop(proxy.send_event(Event::Reply(Asked::Guard(number), reply)));
        };
        self.sentry.guard(&self.host, &origin, shown, answer);
    }

    fn follow(&mut self) {
        self.sentry.follow(self.access.origin().as_deref());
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
                log::line(format_args!("tray: {error}"));
            }
        }
    }

    fn refresh_menus(&mut self) {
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
            // Прежняя строка меню исчезает после того, как встала новая.
            log(
                "menu bar",
                menus::bar(columns.iter().chain(&self.ui.window_menu)).map(|bar| {
                    platform::set_app_menu(&bar);
                    self.menu_bar = Some(bar);
                }),
            );
        }
    }
}

fn millis_since(moment: Option<Instant>) -> Option<u64> {
    moment.map(|moment| u64::try_from(moment.elapsed().as_millis()).unwrap_or(u64::MAX))
}

fn log(what: &str, result: Result<(), String>) {
    if let Err(error) = result {
        log::line(format_args!("{what}: {error}"));
    }
}
