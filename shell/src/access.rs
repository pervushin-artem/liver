//! Что странице окна можно без спроса: ходить по адресу панели и слать сообщения моста с него.
//! Всё остальное — переход запрещён, а что с ним делать, решает Node (`navigate`).

use std::cell::{Cell, RefCell};

use url::Url;

#[derive(Debug)]
pub struct Access {
    origin: RefCell<Option<String>>,
    control_paths: Vec<String>,
    /// Оболочка сейчас ставит свою страницу (ошибку): её переход — не чужой. Действует один раз.
    own_page: Cell<bool>,
}

impl Access {
    pub fn new(control_paths: Vec<String>) -> Self {
        Self {
            origin: RefCell::new(None),
            control_paths,
            own_page: Cell::new(false),
        }
    }

    pub fn origin(&self) -> Option<String> {
        self.origin.borrow().clone()
    }

    /// Открывается панель по этому адресу: с этого мига пускать только его.
    pub fn open_panel(&self, origin: &str) {
        self.origin.replace(Some(origin.to_owned()));
        self.own_page.set(false);
    }

    /// Открывается своя страница оболочки.
    pub fn open_own_page(&self) {
        self.own_page.set(true);
    }

    /// Адрес панели (тот же источник).
    pub fn is_panel(&self, url: &str) -> bool {
        Url::parse(url).is_ok_and(|url| self.same_origin(&url))
    }

    /// Пустить ли переход страницы.
    pub fn may_navigate(&self, url: &str) -> bool {
        let Ok(url) = Url::parse(url) else {
            return false;
        };
        // Свою страницу WebView открывает как about:blank или data: — по системе.
        if matches!(url.scheme(), "about" | "data") {
            return self.own_page.replace(false);
        }
        self.same_origin(&url) && !self.control_paths.iter().any(|path| path == url.path())
    }

    fn same_origin(&self, url: &Url) -> bool {
        self.origin
            .borrow()
            .as_deref()
            .is_some_and(|origin| url.origin().ascii_serialization() == origin)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn access() -> Access {
        let access = Access::new(vec!["/liver-quit".into()]);
        access.open_panel("http://127.0.0.1:4310");
        access
    }

    #[test]
    fn only_the_panel_address() {
        let access = access();
        assert!(access.may_navigate("http://127.0.0.1:4310/login?code=x"));
        assert!(access.may_navigate("http://127.0.0.1:4310/#/agents"));
        for url in [
            "http://127.0.0.1:4311/",
            "https://127.0.0.1:4310/",
            "http://localhost:4310/",
            "http://127.0.0.1:4310@example.com/",
            "http://127.0.0.1:4310.evil.example/",
            "https://example.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "liver://retry",
            "about:blank",
            "data:text/html,x",
            "not an address",
        ] {
            assert!(!access.may_navigate(url), "{url}");
            assert!(!access.is_panel(url), "{url}");
        }
    }

    #[test]
    fn control_paths_go_to_node() {
        let access = access();
        assert!(!access.may_navigate("http://127.0.0.1:4310/liver-quit"));
        assert!(!access.may_navigate("http://127.0.0.1:4310/liver-quit?x#y"));
        assert!(access.may_navigate("http://127.0.0.1:4310/liver-quit-not"));
    }

    #[test]
    fn nothing_before_the_panel_is_known() {
        let access = Access::new(Vec::new());
        assert!(!access.may_navigate("http://127.0.0.1:4310/"));
        assert!(!access.is_panel("http://127.0.0.1:4310/"));
    }

    #[test]
    fn own_page_is_let_in_once_and_not_after_the_panel() {
        let access = access();
        access.open_own_page();
        assert!(access.may_navigate("about:blank"));
        assert!(
            !access.may_navigate("about:blank"),
            "the second one is not ours"
        );
        access.open_own_page();
        access.open_panel("http://127.0.0.1:4310");
        assert!(!access.may_navigate("data:text/html,x"));
    }
}
