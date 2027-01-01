//! Отвечает ли сервер панели. Один поток: окно на экране — спрашивает часто, в трее — редко
//! (сроки — от Node). Сервер не ответил — одно событие и тишина: дальше решает сторож в Node
//! (`host.mjs guard`), пока он не закончит, поток не спрашивает.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::Duration;

use url::Url;

use crate::reply::WatchPace;

const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

enum Order {
    Shown(bool),
    /// Следить за сервером по этому адресу или, `None`, не следить.
    Follow(Option<SocketAddr>),
}

#[derive(Debug, Clone)]
pub struct Watch {
    orders: Sender<Order>,
}

impl Watch {
    /// `on_silence` — сервер не ответил (зовётся из потока сторожа).
    pub fn new(pace: WatchPace, on_silence: impl Fn() + Send + 'static) -> Self {
        let (orders, inbox) = mpsc::channel();
        thread::spawn(move || run(&inbox, pace, on_silence));
        Self { orders }
    }

    pub fn shown(&self, shown: bool) {
        self.send(Order::Shown(shown));
    }

    /// Следить за сервером этого источника; адрес не разобрать — не следить.
    pub fn follow(&self, origin: Option<&str>) {
        self.send(Order::Follow(origin.and_then(server_address)));
    }

    fn send(&self, order: Order) {
        // Поток живёт, пока жив отправитель: сбой возможен только при выходе.
        drop(self.orders.send(order));
    }
}

fn run(inbox: &Receiver<Order>, pace: WatchPace, on_silence: impl Fn()) {
    let (mut shown, mut server) = (false, None);
    loop {
        let order = match server {
            // Следить не за чем — поток спит без срока.
            None => inbox.recv().map_err(|_| RecvTimeoutError::Disconnected),
            Some(_) => inbox.recv_timeout(Duration::from_millis(if shown {
                pace.shown_ms
            } else {
                pace.hidden_ms
            })),
        };
        match order {
            Ok(Order::Follow(next)) => {
                server = next;
                continue;
            }
            Ok(Order::Shown(next)) => {
                let back = next && !shown;
                shown = next;
                // Окно вернулось на экран — спросить сразу.
                if !back {
                    continue;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        if server.is_some_and(|address| !answers(address)) {
            server = None;
            on_silence();
        }
    }
}

fn server_address(origin: &str) -> Option<SocketAddr> {
    let url = Url::parse(origin).ok()?;
    url.socket_addrs(|| None).ok()?.first().copied()
}

/// Любой ответ HTTP — сервер жив; отказ соединения или молчание — нет.
fn answers(server: SocketAddr) -> bool {
    let exchange = || -> std::io::Result<[u8; 5]> {
        let mut stream = TcpStream::connect_timeout(&server, PROBE_TIMEOUT)?;
        stream.set_read_timeout(Some(PROBE_TIMEOUT))?;
        stream.set_write_timeout(Some(PROBE_TIMEOUT))?;
        // Одной записью: запрос по кускам сервер мог бы прочесть не весь.
        let request = format!(
            "GET /api/health?nonce=liver-shell-server-watch HTTP/1.1\r\nHost: {server}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes())?;
        let mut head = [0; 5];
        stream.read_exact(&mut head)?;
        Ok(head)
    };
    exchange().is_ok_and(|head| &head == b"HTTP/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn server(answer: &'static [u8]) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut request = [0; 256];
                let _ = stream.read(&mut request).unwrap();
                stream.write_all(answer).unwrap();
            }
        });
        address
    }

    fn nobody() -> SocketAddr {
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
    }

    #[test]
    fn any_http_answer_is_alive() {
        assert!(answers(server(b"HTTP/1.1 400 Bad Request\r\n\r\n")));
        assert!(!answers(server(b"hello, I am not a web server")));
        assert!(!answers(nobody()));
    }

    #[test]
    fn silence_is_told_once_until_told_to_follow_again() {
        let (sender, silence) = mpsc::channel();
        let watch = Watch::new(
            WatchPace {
                shown_ms: 20,
                hidden_ms: 60_000,
            },
            move || sender.send(()).unwrap(),
        );
        let origin = format!("http://{}", nobody());
        watch.follow(Some(&origin));
        assert!(
            silence.recv_timeout(Duration::from_millis(300)).is_err(),
            "a hidden window asks once a minute"
        );
        watch.shown(true);
        silence.recv_timeout(Duration::from_secs(20)).unwrap();
        assert!(
            silence.recv_timeout(Duration::from_millis(300)).is_err(),
            "told once"
        );
        watch.follow(Some(&origin));
        silence.recv_timeout(Duration::from_secs(20)).unwrap();
    }
}
