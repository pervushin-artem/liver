//! Страница в системном WebView: что ей можно, мост к ней и события от неё.

use std::rc::Rc;

use serde::{Deserialize, Serialize};
use tao::window::Window;
use wry::{NewWindowResponse, PermissionResponse, WebContext, WebView, WebViewBuilder};

use crate::access::Access;
use crate::log;
use crate::platform;
use crate::reply::Start;

#[derive(Debug, Clone)]
pub enum PageEvent {
    /// Страница панели открылась.
    Ready {
        url: String,
    },
    /// Открылась своя страница оболочки (ошибка).
    OwnPageReady,
    /// Нажата правая кнопка.
    Menu {
        editable: bool,
        selected: bool,
    },
    Title(String),
    /// Переход не пущен: что с ним делать, решит Node.
    Refused {
        url: String,
    },
    /// Ответ на `Page::ask_held`: что на странице не закончено и где на ней был человек.
    Held {
        /// Номер вопроса.
        number: u64,
        /// Что потерялось бы вместе со страницей; пусто — ничего.
        held: String,
        place: Option<Place>,
    },
    /// Процесс страницы упал.
    Crashed {
        reason: String,
    },
}

/// Место на странице панели: раздел с выбором и прокрутка.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Place {
    hash: String,
    scroll: u32,
}

impl Place {
    /// Длиннее адрес раздела не бывает.
    const MAX_HASH: usize = 2048;

    fn new(hash: String, scroll: u32) -> Option<Self> {
        (hash.starts_with("#/") && hash.len() <= Self::MAX_HASH).then_some(Self { hash, scroll })
    }
}

/// Что страница просит у окна; модули систем ставят это туда, куда wry не даёт.
#[derive(Clone)]
pub struct Hooks {
    pub event: Rc<dyn Fn(PageEvent)>,
    /// Вопрос страницы `confirm()`: да или нет.
    pub confirm: Rc<dyn Fn(&str) -> bool>,
}

/// Сообщение моста (src/bridge.js). Незнакомое — не разбирается и пропадает.
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Message {
    Ready,
    Menu {
        editable: bool,
        selected: bool,
    },
    Held {
        number: u64,
        held: String,
        hash: String,
        scroll: u32,
    },
}

pub struct Page {
    webview: WebView,
    access: Rc<Access>,
    _keeper: platform::PageKeeper,
    /// WebView требует, чтобы его хранилище жило не меньше него.
    _context: WebContext,
}

impl Page {
    pub fn new(
        window: &Window,
        start: &Start,
        access: Rc<Access>,
        hooks: &Hooks,
        place: Option<&Place>,
    ) -> Result<Self, String> {
        let mut context = WebContext::new(Some(start.profile.join("webview")));
        let builder = WebViewBuilder::new_with_web_context(&mut context)
            .with_initialization_script(bridge(&start.user_agent, place)?)
            .with_background_color(start.window.background())
            .with_navigation_handler({
                let (access, event) = (access.clone(), hooks.event.clone());
                move |url| {
                    let allowed = access.may_navigate(&url);
                    if !allowed {
                        event(PageEvent::Refused { url });
                    }
                    allowed
                }
            })
            // Новые окна не открываются: адрес решается так же, как переход.
            .with_new_window_req_handler({
                let event = hooks.event.clone();
                move |url, _| {
                    event(PageEvent::Refused { url });
                    NewWindowResponse::Deny
                }
            })
            // Микрофон, камера, уведомления, место, чтение буфера — ничего: панели они не нужны.
            .with_permission_handler(|_| PermissionResponse::Deny)
            .with_download_started_handler(|_, _| false)
            .with_ipc_handler({
                let (access, event) = (access.clone(), hooks.event.clone());
                move |request| {
                    let url = request.uri().to_string();
                    if !access.is_panel(&url) {
                        return;
                    }
                    match serde_json::from_str(request.body()) {
                        Ok(Message::Ready) => event(PageEvent::Ready { url }),
                        Ok(Message::Menu { editable, selected }) => {
                            event(PageEvent::Menu { editable, selected })
                        }
                        Ok(Message::Held {
                            number,
                            held,
                            hash,
                            scroll,
                        }) => event(PageEvent::Held {
                            number,
                            held,
                            place: Place::new(hash, scroll),
                        }),
                        Err(error) => log::line(format_args!("page message: {error}")),
                    }
                }
            })
            .with_document_title_changed_handler({
                let event = hooks.event.clone();
                move |title| event(PageEvent::Title(title))
            })
            .with_on_page_load_handler({
                let (access, event) = (access.clone(), hooks.event.clone());
                move |stage, url| {
                    if matches!(stage, wry::PageLoadEvent::Finished) && !access.is_panel(&url) {
                        event(PageEvent::OwnPageReady);
                    }
                }
            })
            .with_hotkeys_zoom(false)
            .with_general_autofill_enabled(false)
            .with_devtools(false);
        let builder = platform::tune(builder, &start.store_id, hooks);
        let webview =
            platform::build(builder, window).map_err(|error| format!("WebView: {error}"))?;
        let keeper = platform::adopt(&webview, hooks.clone())?;
        Ok(Self {
            webview,
            access,
            _keeper: keeper,
            _context: context,
        })
    }

    /// Открыть панель по ссылке входа.
    pub fn open_panel(&self, url: &str) -> Result<(), String> {
        self.webview
            .load_url(url)
            .map_err(|error| error.to_string())
    }

    /// Показать свою страницу (ошибку).
    pub fn open_own(&self, html: &str) -> Result<(), String> {
        self.access.open_own_page();
        self.webview
            .load_html(html)
            .map_err(|error| error.to_string())
    }

    /// Видно ли окно: скрытая страница сама ничего не делает (document.visibilityState).
    pub fn set_visible(&self, visible: bool) -> Result<(), String> {
        self.webview
            .set_visible(visible)
            .map_err(|error| error.to_string())?;
        platform::set_memory_low(&self.webview, !visible);
        Ok(())
    }

    /// Спросить, что на странице не закончено; ответ — `PageEvent::Held` с тем же номером.
    pub fn ask_held(&self, number: u64) -> Result<(), String> {
        self.run(&format!(
            r#"window.dispatchEvent(new CustomEvent("liver:held", {{ detail: {number} }}))"#
        ))
    }

    /// Войти заново, не перечитывая страницы: ссылку она исполняет сама (web-panel/public/app-api.js).
    pub fn renew(&self, url: &str) -> Result<(), String> {
        let url = serde_json::to_string(url).map_err(|error| error.to_string())?;
        self.run(&format!(
            r#"window.dispatchEvent(new CustomEvent("liver:login", {{ detail: {url} }}))"#
        ))
    }

    /// Снять процесс зависшей страницы; сама страница после этого не нужна.
    pub fn kill(&self) {
        platform::kill_page(&self.webview);
    }

    pub fn run(&self, script: &str) -> Result<(), String> {
        self.webview
            .evaluate_script(script)
            .map_err(|error| error.to_string())
    }
}

/// Мост с добавкой к User-Agent и местом, на которое вернуться.
fn bridge(user_agent: &str, place: Option<&Place>) -> Result<String, String> {
    let place = serde_json::to_string(&place).map_err(|error| error.to_string())?;
    // Место — последним: в нём текст со страницы, и подстановок после него нет.
    Ok(include_str!("bridge.js")
        .replace("${__USER_AGENT__}", user_agent)
        .replace("= __PLACE__;", &format!("= {place};")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_gets_the_user_agent() {
        let script = bridge("Liver/1", None).unwrap();
        assert!(
            script.contains("${navigator.userAgent} Liver/1`"),
            "{script}"
        );
    }

    #[test]
    fn bridge_gets_the_place_as_data() {
        assert!(bridge("x", None).unwrap().contains("const left = null;"));
        let place = Place::new("#/agent/\"+alert(1)+\"".into(), 7).unwrap();
        let script = bridge("x", Some(&place)).unwrap();
        assert!(
            script.contains(r##"const left = {"hash":"#/agent/\"+alert(1)+\"","scroll":7};"##),
            "{script}"
        );
        for hash in ["", "#k=secret", "https://example.com/"] {
            assert_eq!(Place::new(hash.into(), 0), None, "{hash}");
        }
        assert_eq!(Place::new(format!("#/{}", "x".repeat(3000)), 0), None);
    }

    #[test]
    fn only_known_messages() {
        let parse = |text: &str| serde_json::from_str::<Message>(text);
        assert_eq!(parse(r#"{"type":"ready"}"#).unwrap(), Message::Ready);
        assert_eq!(
            parse(r#"{"type":"menu","editable":true,"selected":false}"#).unwrap(),
            Message::Menu {
                editable: true,
                selected: false
            }
        );
        assert!(matches!(
            parse(r##"{"type":"held","number":3,"held":"","hash":"#/","scroll":0}"##).unwrap(),
            Message::Held { number: 3, .. }
        ));
        assert!(parse(r#"{"type":"run","command":"x"}"#).is_err());
        assert!(parse(r#""ready""#).is_err());
    }
}
