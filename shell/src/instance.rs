//! Одна копия программы на профиль окна. Первая держит замок файла (`instance.lock`; снимает его
//! система, даже если программу убили) и слушает петлю; порт и секрет лежат в `instance.json` той
//! же папки, доступной только этому человеку. Вторая передаёт по ним команду и выходит.

use std::fs::{self, File, TryLockError};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::platform;

/// Сколько вторая копия ждёт, пока первая допишет файл связи и ответит.
const ANSWER_WAIT: Duration = Duration::from_secs(10);
/// Срок одного обмена: молчащее соединение не держит очередь остальных.
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(2);
/// Просьба длиннее этого — не наша.
const MAX_REQUEST: u64 = 512;
const ACCEPTED: &str = "ok";

pub enum Instance {
    /// Эта копия — первая.
    First(First),
    /// Первая уже работает, команда ей передана.
    Passed,
}

/// Первая копия: место занято, пока живо это значение.
pub struct First {
    _lock: File,
    /// Команды следующих запусков. Принимаются сразу: пока строится окно, они ждут здесь.
    pub commands: Option<Receiver<String>>,
}

#[derive(Serialize, Deserialize)]
struct Contact {
    port: u16,
    pid: u32,
    secret: String,
}

/// Стать первой копией или передать `command` той, что уже работает. Зовётся до цикла событий:
/// второй копии окно и графика не нужны.
pub fn claim(folder: &Path, secret: &str, command: &str) -> Result<Instance, String> {
    let contact = folder.join("instance.json");
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(folder.join("instance.lock"))
        .map_err(|error| format!("instance.lock: {error}"))?;
    let deadline = Instant::now() + ANSWER_WAIT;
    loop {
        // Замок пробуется каждый раз: первая копия могла как раз выйти.
        match lock.try_lock() {
            Ok(()) => {
                let commands =
                    listen(&contact, secret).map_err(|error| format!("instance.json: {error}"))?;
                return Ok(Instance::First(First {
                    _lock: lock,
                    commands: Some(commands),
                }));
            }
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(error)) => return Err(format!("instance.lock: {error}")),
        }
        if pass(&contact, command).is_ok() {
            return Ok(Instance::Passed);
        }
        if Instant::now() > deadline {
            return Err("Liver is already running but does not answer".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn listen(contact: &Path, secret: &str) -> std::io::Result<Receiver<String>> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let secret = secret.to_owned();
    let text = serde_json::to_string(&Contact {
        port: listener.local_addr()?.port(),
        pid: std::process::id(),
        secret: secret.clone(),
    })?;
    platform::create_private_file(contact)?.write_all(text.as_bytes())?;
    let (sender, commands) = mpsc::channel();
    thread::spawn(move || {
        for stream in listener.incoming() {
            match stream.and_then(|stream| receive(stream, &secret)) {
                // Читателя нет, только когда программа уже закрывается.
                Ok(command) => drop(sender.send(command)),
                Err(error) => eprintln!("liver-shell: second start: {error}"),
            }
        }
    });
    Ok(commands)
}

fn receive(mut stream: TcpStream, secret: &str) -> std::io::Result<String> {
    stream.set_read_timeout(Some(EXCHANGE_TIMEOUT))?;
    stream.set_write_timeout(Some(EXCHANGE_TIMEOUT))?;
    let mut line = String::new();
    BufReader::new((&stream).take(MAX_REQUEST)).read_line(&mut line)?;
    let refused = || std::io::Error::other("refused");
    let (given, command) = line.trim_end().split_once(' ').ok_or_else(refused)?;
    if !same_secret(given, secret) {
        return Err(refused());
    }
    writeln!(stream, "{ACCEPTED}")?;
    Ok(command.to_owned())
}

/// Сравнение за одно время, где бы ни было первое различие.
fn same_secret(given: &str, expected: &str) -> bool {
    given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

fn pass(contact: &Path, command: &str) -> std::io::Result<()> {
    let Contact { port, pid, secret } = serde_json::from_str(&fs::read_to_string(contact)?)?;
    let mut stream = TcpStream::connect_timeout(
        &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        EXCHANGE_TIMEOUT,
    )?;
    stream.set_read_timeout(Some(EXCHANGE_TIMEOUT))?;
    stream.set_write_timeout(Some(EXCHANGE_TIMEOUT))?;
    platform::let_come_forward(pid);
    writeln!(stream, "{secret} {command}")?;
    let mut answer = String::new();
    BufReader::new(stream.take(MAX_REQUEST)).read_line(&mut answer)?;
    if answer.trim_end() == ACCEPTED {
        Ok(())
    } else {
        Err(std::io::Error::other("no answer"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("liver-shell-{name}-{}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn second_start_passes_its_command_and_a_stranger_does_not() {
        let folder = Folder::new("second");
        let Instance::First(First {
            _lock,
            commands: Some(commands),
        }) = claim(&folder.0, "secret", "show").unwrap()
        else {
            panic!("nobody else is running");
        };
        let second = claim(&folder.0, "other", "show").unwrap();
        assert!(matches!(second, Instance::Passed));
        assert_eq!(commands.recv_timeout(ANSWER_WAIT).unwrap(), "show");

        let contact = folder.0.join("instance.json");
        let Contact { port, pid, .. } =
            serde_json::from_str(&fs::read_to_string(&contact).unwrap()).unwrap();
        fs::write(
            &contact,
            serde_json::to_string(&Contact {
                port,
                pid,
                secret: "stolen".into(),
            })
            .unwrap(),
        )
        .unwrap();
        assert!(pass(&contact, "quit").is_err(), "a wrong secret is refused");
        assert!(commands.recv_timeout(Duration::from_millis(200)).is_err());
    }

    #[test]
    fn a_contact_left_by_a_dead_copy_does_not_stop_the_start() {
        let folder = Folder::new("stale");
        fs::write(
            folder.0.join("instance.json"),
            r#"{"port":9,"pid":1,"secret":"old"}"#,
        )
        .unwrap();
        assert!(matches!(
            claim(&folder.0, "secret", "show").unwrap(),
            Instance::First(_)
        ));
    }

    #[test]
    fn secrets() {
        assert!(same_secret("abc", "abc"));
        assert!(!same_secret("abd", "abc"));
        assert!(!same_secret("", "abc"));
        assert!(!same_secret("abcd", "abc"));
    }
}
