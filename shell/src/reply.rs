//! Ответы Node (`host.mjs`) на вопросы оболочки. Непонятный ответ — ошибка разбора, а не догадка. Кроме пунктов меню:
//! панель обновляется раньше программы, и из-за пункта, которого эта программа не знает, вход не отменяется.

use std::ops::Deref;
use std::path::PathBuf;

use serde::Deserialize;
use serde_json::Value;

use crate::platform;

#[derive(Debug, Deserialize)]
pub struct Reply {
    #[serde(flatten)]
    pub action: Action,
    /// Подписи и меню на языке панели: язык меняют в самой панели, поэтому они приходят с каждым входом.
    pub ui: Option<Box<Ui>>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "do", rename_all = "lowercase")]
pub enum Action {
    Exit,
    Open(Box<Start>),
    Load {
        url: String,
        origin: String,
    },
    Page {
        html: String,
        message: String,
    },
    Login,
    Title {
        title: String,
    },
    Quit,
    None,
    /// Другой номер протокола: этот ответ одинаков у всех номеров.
    Mismatch {
        /// Номер панели; наш — `host::PROTOCOL`.
        protocol: u32,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    pub profile: PathBuf,
    /// Секрет связи второго запуска с первым.
    pub secret: String,
    /// Имя хранилища страницы там, где его задают не папкой (macOS): 32 шестнадцатеричных знака.
    pub store_id: String,
    pub window: WindowSize,
    pub watch: WatchPace,
    /// Адреса панели, переход на которые — просьба к оболочке, а не страница.
    pub control_paths: Vec<String>,
    pub user_agent: String,
    pub pause_script: String,
    /// Сколько окно лежит в трее до того, как его страница отпускается.
    pub release_after_ms: u64,
    /// Кто окно на панели задач; `None` — у системы это решает не программа.
    pub taskbar: Option<platform::Taskbar>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSize {
    pub width: f64,
    pub height: f64,
    pub min_width: f64,
    pub min_height: f64,
    /// Цвет окна, пока страницы нет: красный, зелёный, синий.
    background: [u8; 3],
}

impl WindowSize {
    pub fn background(&self) -> (u8, u8, u8, u8) {
        let [red, green, blue] = self.background;
        (red, green, blue, u8::MAX)
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchPace {
    pub shown_ms: u64,
    pub hidden_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ui {
    pub title: String,
    pub tooltip: String,
    pub tray: Items,
    /// Строка меню; `None` — у системы её нет.
    pub app_menu: Option<Vec<MenuColumn>>,
    /// Последний её столбец, «Окно». Отдельно: программа 0.1.2 его ролей не знает, а незнакомое поле пропускает.
    pub window_menu: Option<MenuColumn>,
    /// Меню правой кнопки: номер — «правится» × 2 + «выделено» × 1.
    pub context: [Items; 4],
    pub dialog: DialogLabels,
    pub uninstall: Question,
    /// «Обновить окно», когда на странице есть незаконченное.
    pub reload: Question,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MenuColumn {
    pub label: String,
    pub items: Items,
}

/// Пункты меню; незнакомые этой программе пропущены.
#[derive(Debug, Clone, Deserialize)]
#[serde(from = "Vec<Value>")]
pub struct Items(Vec<Item>);

impl From<Vec<Value>> for Items {
    fn from(given: Vec<Value>) -> Self {
        Self(
            given
                .into_iter()
                .filter_map(|item| serde_json::from_value(item).ok())
                .collect(),
        )
    }
}

impl Deref for Items {
    type Target = [Item];

    fn deref(&self) -> &[Item] {
        &self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Item {
    Separator,
    Action {
        id: String,
        label: String,
    },
    Role {
        role: Role,
        label: String,
        enabled: bool,
    },
}

/// Пункты, которые исполняет сама система (имена — как в desktop/tray-menu.mjs).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    About,
    Hide,
    HideOthers,
    Unhide,
    Quit,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Minimize,
    Close,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DialogLabels {
    pub ok: String,
    pub cancel: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Question {
    pub title: String,
    pub detail: String,
    pub ok: String,
    pub cancel: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_by_name() {
        let parse = |text: &str| serde_json::from_str::<Reply>(text).map(|reply| reply.action);
        assert!(matches!(parse(r#"{"do":"quit"}"#), Ok(Action::Quit)));
        assert!(matches!(
            parse(r#"{"do":"load","url":"u","origin":"o"}"#),
            Ok(Action::Load { .. })
        ));
        assert!(matches!(
            parse(r#"{"do":"mismatch","protocol":99}"#),
            Ok(Action::Mismatch { protocol: 99 })
        ));
        assert!(parse(r#"{"do":"load"}"#).is_err(), "no address");
        assert!(parse(r#"{"do":"format-disk"}"#).is_err(), "unknown action");
        assert!(parse("{}").is_err());
    }

    #[test]
    fn menu_items() {
        let items: Items =
            serde_json::from_str(r#"[{"kind":"separator"},{"kind":"action","id":"open","label":"Open"},{"kind":"role","role":"selectAll","label":"All","enabled":true}]"#).unwrap();
        assert_eq!(items[0], Item::Separator);
        assert!(matches!(
            items[2],
            Item::Role {
                role: Role::SelectAll,
                enabled: true,
                ..
            }
        ));
    }

    #[test]
    fn unknown_menu_items_are_skipped() {
        let items: Items =
            serde_json::from_str(r#"[{"kind":"role","role":"fly","label":"Fly","enabled":true},{"kind":"slider","label":"x"},7,{"kind":"action","id":"open","label":"Open"}]"#).unwrap();
        let open = Item::Action {
            id: "open".into(),
            label: "Open".into(),
        };
        assert_eq!(*items, [open]);
    }
}
