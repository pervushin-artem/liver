//! Вопросы к Node: `node host.mjs <вопрос> <номер протокола>`, JSON на stdin, одна строка JSON в ответ.

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

use crate::log;
use crate::options::HOST_FILE;
use crate::platform;
use crate::reply::{Action, Reply};

/// Номер договора о вопросах и ответах — тот же, что `PROTOCOL` в host.mjs. Программа и панель
/// обновляются порознь: с другим номером `host.mjs` отвечает `mismatch`, и окно не открывается.
pub const PROTOCOL: u32 = 1;

/// Дольше этого не отвечает ни один вопрос: вход ждёт сервер панели до минуты (panel-link.mjs).
const ANSWER_TIMEOUT: Duration = Duration::from_secs(120);

/// Текст для человека, когда Node не запустился и сказать на языке панели некому: на обоих языках.
pub fn broken_text(reason: &str) -> String {
    const KEY: &str = "desktop.shell.broken";
    let text = |dictionary: &str| {
        serde_json::from_str::<Value>(dictionary)
            .ok()
            .and_then(|words| {
                words[KEY]
                    .as_str()
                    .map(|text| text.replace("{reason}", reason))
            })
            .unwrap_or_default()
    };
    format!(
        "{}\n\n{}",
        text(include_str!("../../locales/en/desktop.json")),
        text(include_str!("../../locales/ru/desktop.json"))
    )
}

#[derive(Debug, Clone)]
pub struct Host {
    node: OsString,
    script: PathBuf,
}

/// Сторож сервера, пока тот молчит (`host.mjs guard`). Значение исчезло — stdin закрыт, и он выходит.
#[derive(Debug)]
pub struct Guard {
    stdin: ChildStdin,
}

impl Guard {
    /// Окно показали или убрали: сторож спрашивает сервер чаще или реже.
    pub fn shown(&mut self, shown: bool) {
        // Сторож мог как раз выйти — его ответ уже в пути.
        drop(writeln!(self.stdin, "{}", json!({ "shown": shown })));
    }
}

impl Host {
    /// `folder` — папка с `host.mjs`. Node: `LIVER_NODE`, принесённый с Liver, из PATH.
    pub fn new(folder: &Path) -> Self {
        let bundled = folder
            .parent()
            .map(platform::bundled_node)
            .filter(|node| node.is_file());
        let node = std::env::var_os("LIVER_NODE")
            .filter(|node| !node.is_empty())
            .or(bundled.map(Into::into))
            .unwrap_or_else(|| "node".into());
        Self {
            node,
            script: folder.join(HOST_FILE),
        }
    }

    /// Спросить и дождаться ответа.
    pub fn ask(&self, question: &str, input: &Value) -> Result<Reply, String> {
        let (mut child, stdin) = self.start(question, input)?;
        drop(stdin);
        let stdout = child.stdout.take();
        let (sender, answer) = mpsc::channel();
        thread::spawn(move || drop(sender.send(read_reply(stdout))));
        let reply = answer.recv_timeout(ANSWER_TIMEOUT).unwrap_or_else(|_| {
            // Завис: снять; снят ли он уже сам — неважно.
            drop(child.kill());
            Err("no answer in time".into())
        });
        drop(child.wait());
        reply.map_err(|error| format!("{question}: {error}"))
    }

    /// Спросить, не останавливая окна; ответ придёт в `then` из другого потока.
    pub fn ask_later(
        &self,
        question: &'static str,
        input: Value,
        then: impl FnOnce(Result<Reply, String>) + Send + 'static,
    ) {
        let host = self.clone();
        thread::spawn(move || then(host.ask(question, &input)));
    }

    /// Поставить сторожа замолчавшего сервера. Предела времени нет: он ждёт, пока сервер молчит.
    pub fn guard(
        &self,
        input: &Value,
        then: impl FnOnce(Result<Reply, String>) + Send + 'static,
    ) -> Result<Guard, String> {
        let (mut child, stdin) = self.start("guard", input)?;
        thread::spawn(move || {
            let reply = read_reply(child.stdout.take());
            drop(child.wait());
            then(reply);
        });
        Ok(Guard { stdin })
    }

    fn start(&self, question: &str, input: &Value) -> Result<(Child, ChildStdin), String> {
        let mut command = Command::new(&self.node);
        command
            .arg(&self.script)
            .arg(question)
            .arg(PROTOCOL.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        platform::prepare_child(&mut command);
        let mut child = command
            .spawn()
            .map_err(|error| format!("{}: {error}", self.node.to_string_lossy()))?;
        log::follow(child.stderr.take());
        let asked = child
            .stdin
            .take()
            .ok_or_else(|| "no stdin".to_owned())
            .and_then(|mut stdin| match writeln!(stdin, "{input}") {
                Ok(()) => Ok(stdin),
                Err(error) => Err(error.to_string()),
            });
        match asked {
            Ok(stdin) => Ok((child, stdin)),
            Err(error) => {
                // Без вопроса ему делать нечего; снят ли он уже сам — неважно.
                drop(child.kill());
                drop(child.wait());
                Err(error)
            }
        }
    }
}

fn read_reply(stdout: Option<impl std::io::Read>) -> Result<Reply, String> {
    let mut line = String::new();
    BufReader::new(stdout.ok_or("no stdout")?)
        .read_line(&mut line)
        .map_err(|error| error.to_string())?;
    if line.is_empty() {
        return Err("no answer".into());
    }
    let reply: Reply = serde_json::from_str(&line).map_err(|error| error.to_string())?;
    match reply.action {
        Action::Mismatch { protocol } => Err(format!(
            "the window program speaks protocol {PROTOCOL}, the panel speaks {protocol}"
        )),
        _ => Ok(reply),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broken_text_is_in_both_languages() {
        let text = broken_text("because");
        assert_eq!(text.matches("because").count(), 2, "{text}");
    }

    #[test]
    fn a_silent_or_strange_answer_is_an_error() {
        assert!(read_reply(Some(&b""[..])).is_err());
        assert!(read_reply(Some(&b"hello\n"[..])).is_err());
        assert!(read_reply(Some(&b"{\"do\":\"none\"}\nmore"[..])).is_ok());
    }

    #[test]
    fn another_protocol_is_an_error_with_both_numbers() {
        let error = read_reply(Some(&b"{\"do\":\"mismatch\",\"protocol\":99}\n"[..])).unwrap_err();
        assert!(
            error.contains("99") && error.contains(&PROTOCOL.to_string()),
            "{error}"
        );
    }

    #[test]
    fn a_missing_node_is_an_error_and_not_a_crash() {
        let host = Host {
            node: "no-such-node-for-liver".into(),
            script: HOST_FILE.into(),
        };
        assert!(host.ask("title", &json!({})).is_err());
    }
}
