//! Страница в системном WebView: что ей можно, мост к ней и события от неё.

use std::rc::Rc;

use serde::Deserialize;
use tao::window::Window;
use wry::{NewWindowResponse, PermissionResponse, WebContext, WebView, WebViewBuilder};

use crate::access::Access;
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
    /// Процесс страницы упал.
    Crashed {
        reason: String,
    },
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
    Menu { editable: bool, selected: bool },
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
    ) -> Result<Self, String> {
        let mut context = WebContext::new(Some(start.profile.join("webview")));
        let builder = WebViewBuilder::new_with_web_context(&mut context)
            .with_initialization_script(bridge(&start.user_agent))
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
                        Err(error) => eprintln!("liver-shell: page message: {error}"),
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

    pub fn run(&self, script: &str) -> Result<(), String> {
        self.webview
            .evaluate_script(script)
            .map_err(|error| error.to_string())
    }
}

/// Мост с добавкой к User-Agent.
fn bridge(user_agent: &str) -> String {
    include_str!("bridge.js").replace("${__USER_AGENT__}", user_agent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_gets_the_user_agent() {
        let script = bridge("Liver/1");
        assert!(
            script.contains("${navigator.userAgent} Liver/1`"),
            "{script}"
        );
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
        assert!(parse(r#"{"type":"run","command":"x"}"#).is_err());
        assert!(parse(r#""ready""#).is_err());
    }
}
