//! Проверочная копия: `LIVER_TEST_REPORT=<файл>` — строки JSON о загрузках, как у программы на
//! Electron (tools/measure-window.mjs, tests/test-shell-window.mjs). На экран такая копия не выходит;
//! `LIVER_TEST_SHOW=1` разрешает окно — только для одноразовой машины. `LIVER_TEST_COMMAND` —
//! команда, которую второй запуск передаёт первому вместо «показать окно».

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::log;

#[derive(Debug, Clone)]
pub struct Report {
    file: Option<PathBuf>,
    show: bool,
}

impl Report {
    pub fn from_env() -> Self {
        let file = std::env::var_os("LIVER_TEST_REPORT")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        Self {
            file,
            show: std::env::var_os("LIVER_TEST_SHOW").is_some_and(|value| value == "1"),
        }
    }

    /// Это проверочная копия.
    pub fn active(&self) -> bool {
        self.file.is_some()
    }

    /// Можно ли показать окно на экране.
    pub fn may_show(&self) -> bool {
        !self.active() || self.show
    }

    /// Команда первому экземпляру от проверки; у обычного запуска её нет.
    pub fn command(&self) -> Option<String> {
        self.file
            .as_ref()
            .and_then(|_| std::env::var("LIVER_TEST_COMMAND").ok())
    }

    /// Дописать событие; сбой записи — строкой в журнал, окну он не мешает.
    pub fn note(&self, event: &Value) {
        let Some(file) = &self.file else { return };
        let mut event = event.clone();
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |now| now.as_millis());
        if let Value::Object(fields) = &mut event {
            fields.insert("at".into(), json!(u64::try_from(at).unwrap_or(u64::MAX)));
        }
        let written = OpenOptions::new()
            .create(true)
            .append(true)
            .open(file)
            .and_then(|mut out| out.write_all(format!("{event}\n").as_bytes()));
        if let Err(error) = written {
            log::line(format_args!("report: {error}"));
        }
    }
}
