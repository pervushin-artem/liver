//! Одна копия программы на профиль окна. Первая держит замок файла (`instance.lock`; снимает его
//! система, даже если программу убили) и слушает петлю; порт и секрет лежат в `instance.json` той
//! же папки, доступной только этому человеку. Вторая передаёт по ним команду и выходит.

use std::fs::{self, File, TryLockError};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::{dialog, log, platform};

/// Сколько вторая копия ждёт, пока первая допишет файл связи.
const CONTACT_WAIT: Duration = Duration::from_secs(10);
/// Срок просьбы: соединение, которое молчит или цедит по байту, не держит очередь остальных.
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(2);
/// Сколько ждать, пока команду возьмёт цикл событий: дольше его не занимает и постройка WebView, а зависшее окно
/// не отвечает вовсе.
const TAKEN_WAIT: Duration = Duration::from_secs(15);
/// Как часто при этом смотреть, не стоит ли цикл под вопросом человеку.
const DIALOG_POLL: Duration = Duration::from_millis(500);
/// Вторая копия ждёт ответа чуть дольше, чем первая — своего цикла событий.
const ANSWER_WAIT: Duration = Duration::from_secs(17);
/// Передышка, когда система не даёт принять соединение (кончились дескрипторы).
const ACCEPT_PAUSE: Duration = Duration::from_secs(1);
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
    pub commands: Option<Receiver<Request>>,
}

/// Команда следующего запуска. Он узнаёт, что её взяли: принять соединение может и зависшее окно.
#[derive(Debug)]
pub struct Request {
    command: String,
    taken: Sender<()>,
}

impl Request {
    /// Зовёт цикл событий.
    pub fn take(self) -> String {
        // Вторая копия могла уже не дождаться.
        self.taken.send(()).ok();
        self.command
    }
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
    let deadline = Instant::now() + CONTACT_WAIT;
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

fn listen(contact: &Path, secret: &str) -> std::io::Result<Receiver<Request>> {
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
            let stream = match stream {
                Ok(stream) => stream,
                Err(error) => {
                    log::line(format_args!("second start: {error}"));
                    thread::sleep(ACCEPT_PAUSE);
                    continue;
                }
            };
            match receive(stream, &secret) {
                Ok((stream, command)) => {
                    let (taken, answer) = mpsc::channel();
                    // Читателя нет, только когда программа уже закрывается.
                    drop(sender.send(Request { command, taken }));
                    thread::spawn(move || confirm_taken(stream, &answer));
                }
                Err(error) => log::line(format_args!("second start: {error}")),
            }
        }
    });
    Ok(commands)
}

/// Ответить второй копии, когда цикл событий взял команду. Молчит — окно зависло, и ответа не будет.
fn confirm_taken(mut stream: TcpStream, answer: &Receiver<()>) {
    let until = Instant::now() + TAKEN_WAIT;
    let taken = loop {
        match answer.recv_timeout(DIALOG_POLL) {
            Ok(()) => break true,
            Err(RecvTimeoutError::Disconnected) => break false,
            Err(RecvTimeoutError::Timeout) if dialog::is_open() => break true,
            Err(RecvTimeoutError::Timeout) if Instant::now() > until => break false,
            Err(RecvTimeoutError::Timeout) => {}
        }
    };
    if taken {
        // Вторая копия могла уже уйти.
        drop(writeln!(stream, "{ACCEPTED}"));
    } else {
        log::line("second start: the window does not take commands");
    }
}

/// Соединение с одним сроком на весь обмен.
struct Exchange {
    stream: TcpStream,
    until: Instant,
}

impl Exchange {
    fn new(stream: TcpStream, limit: Duration) -> io::Result<Self> {
        stream.set_write_timeout(Some(EXCHANGE_TIMEOUT))?;
        Ok(Self {
            stream,
            until: Instant::now() + limit,
        })
    }

    fn read_line(&mut self) -> io::Result<String> {
        let mut line = String::new();
        BufReader::new(self.take(MAX_REQUEST)).read_line(&mut line)?;
        Ok(line)
    }
}

impl Read for Exchange {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        self.stream.set_read_timeout(Some(left))?;
        self.stream.read(buffer)
    }
}

fn receive(stream: TcpStream, secret: &str) -> io::Result<(TcpStream, String)> {
    let mut exchange = Exchange::new(stream, EXCHANGE_TIMEOUT)?;
    let line = exchange.read_line()?;
    let refused = || std::io::Error::other("refused");
    let (given, command) = line.trim_end().split_once(' ').ok_or_else(refused)?;
    if !same_secret(given, secret) {
        return Err(refused());
    }
    Ok((exchange.stream, command.to_owned()))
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
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let stream = TcpStream::connect_timeout(&address, EXCHANGE_TIMEOUT)?;
    let mut exchange = Exchange::new(stream, ANSWER_WAIT)?;
    platform::let_come_forward(pid);
    writeln!(exchange.stream, "{secret} {command}")?;
    if exchange.read_line()?.trim_end() == ACCEPTED {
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
        let event_loop = thread::spawn(move || {
            let command = commands.recv_timeout(ANSWER_WAIT).unwrap().take();
            (command, commands)
        });
        let second = claim(&folder.0, "other", "show").unwrap();
        assert!(matches!(second, Instance::Passed));
        let (command, commands) = event_loop.join().unwrap();
        assert_eq!(command, "show");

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
    fn a_window_that_does_not_take_the_command_is_not_alive() {
        let folder = Folder::new("stuck");
        let first = claim(&folder.0, "secret", "show").unwrap();
        let second = claim(&folder.0, "other", "show");
        assert!(second.is_err(), "accepted by the socket, taken by nobody");
        drop(first);
    }

    #[test]
    fn a_connection_that_drips_bytes_is_dropped_in_time() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut slow = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        thread::spawn(move || {
            while slow.write_all(b"x").is_ok() {
                thread::sleep(Duration::from_millis(100));
            }
        });
        let started = Instant::now();
        assert!(receive(listener.accept().unwrap().0, "secret").is_err());
        assert!(started.elapsed() < EXCHANGE_TIMEOUT * 3);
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
