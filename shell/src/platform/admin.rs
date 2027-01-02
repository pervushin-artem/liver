//! Просьбы, ради которых Liver нужны права администратора. Права просит сама эта программа: человек видит одно окно
//! UAC, и названа в нём она. С правами она умеет ровно то, что в `JOBS`.
//!
//! План — JSON в шестнадцатеричной записи внутри командной строки: файл человека любая его программа подменила бы,
//! пока он отвечает в окне UAC. Проверяет план и тот, кто просит права, и тот, кто их получил.

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};

use serde::de::DeserializeOwned;
use windows::Win32::Foundation::{ERROR_CANCELLED, ERROR_TIMEOUT, WAIT_OBJECT_0, WIN32_ERROR};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
use windows::Win32::UI::Shell::{
    SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
use windows::core::{HSTRING, PCWSTR, w};

use super::{folder, tasks};
use crate::log;

/// Предел командной строки Windows — 32 767 знаков; плану хватает и четверти.
const LIMIT: usize = 16 * 1024;
/// Другим программам — только читать: ни записать, ни переименовать, ни удалить.
const SHARE_READ: u32 = 1;
/// Коды выхода, которые ждёт console-core/platform/elevation.mjs; прочие — код ошибки Windows (HRESULT) как есть.
const FAILED: i32 = 1;
const BAD_PLAN: i32 = 2;
/// Человек уже ответил «Да»: сама работа — доли секунды, дольше — завис Планировщик или диск.
const WORK_MS: u32 = 60_000;

/// Проверенная просьба: осталось исполнить.
pub type Work = Box<dyn FnOnce() -> Result<(), Refusal>>;
type Check = fn(&Path, &str) -> Result<Work, Refusal>;

/// Что делается правами этого процесса; второй параметр программы — план.
const JOBS: [(&str, Check); 2] = [(tasks::JOB, tasks::check), (folder::JOB, folder::check)];
/// С ним первый параметр — та же просьба, но права сначала спросить.
const AS_ADMIN: &str = "-as-admin";

/// Почему не вышло: код выхода и строка в stderr.
#[derive(Debug)]
pub struct Refusal {
    pub code: i32,
    pub text: String,
}

impl Refusal {
    pub fn plan(text: String) -> Self {
        Self {
            code: BAD_PLAN,
            text,
        }
    }

    pub fn here(text: impl ToString) -> Self {
        Self {
            code: FAILED,
            text: text.to_string(),
        }
    }
}

impl From<windows::core::Error> for Refusal {
    fn from(error: windows::core::Error) -> Self {
        let code = error.code();
        Self {
            code: if code.is_err() { code.0 } else { FAILED },
            text: error.to_string(),
        }
    }
}

impl From<io::Error> for Refusal {
    fn from(error: io::Error) -> Self {
        match error.raw_os_error() {
            Some(code) => Self::from(windows::core::Error::from(
                WIN32_ERROR(code.cast_unsigned()).to_hresult(),
            )),
            None => Self::here(error),
        }
    }
}

/// Код выхода, если просят работу, а не окно: 0 — сделано, 1223 — человек ответил «Нет» в окне UAC, 2 — негодный план,
/// прочее — код ошибки Windows. У копии с правами он один и говорит, почему не вышло: её stderr не слышен.
pub fn run(mut args: impl Iterator<Item = OsString>) -> Option<i32> {
    let asked = args.next()?.into_string().ok()?;
    let job = asked.strip_suffix(AS_ADMIN).unwrap_or(&asked);
    let check = JOBS.iter().find(|(name, _)| *name == job);
    if check.is_none() && asked != folder::MAKE {
        return None;
    }
    let given = args.next().and_then(|text| text.into_string().ok());
    let given = given.unwrap_or_default();
    let outcome = match check {
        Some((_, check)) => work(job, *check, job != asked, &given),
        None => folder::make(&given),
    };
    Some(outcome.unwrap_or_else(|error| {
        log::line(format_args!(
            "{}: {}",
            job.trim_start_matches('-'),
            error.text
        ));
        error.code
    }))
}

fn work(job: &str, check: Check, as_admin: bool, encoded: &str) -> Result<i32, Refusal> {
    let program = std::env::current_exe()?;
    // До окна UAC: о негодном плане человека не спрашивают.
    let work = check(&program, encoded)?;
    if as_admin {
        return ask(job, encoded);
    }
    work()?;
    Ok(0)
}

pub fn hex(text: &str) -> String {
    text.bytes()
        .fold(String::new(), |out, byte| out + &format!("{byte:02x}"))
}

pub fn read<T: DeserializeOwned>(encoded: &str) -> Result<T, String> {
    if encoded.is_empty() || encoded.len() > LIMIT || !encoded.len().is_multiple_of(2) {
        return Err(format!("plan of {} characters", encoded.len()));
    }
    let bytes = encoded
        .as_bytes()
        .chunks(2)
        .map(|pair| {
            let digits = std::str::from_utf8(pair).ok()?;
            u8::from_str_radix(digits, 16).ok()
        })
        .collect::<Option<Vec<_>>>()
        .ok_or("plan: not hexadecimal")?;
    serde_json::from_slice(&bytes).map_err(|error| format!("plan: {error}"))
}

/// Строка для командной строки или пути: кавычка или управляющий знак её разорвали бы.
pub fn plain(text: &str) -> Result<&str, String> {
    if text
        .chars()
        .any(|letter| letter.is_control() || letter == '"')
    {
        return Err(format!("control character or quote: {text:?}"));
    }
    Ok(text)
}

/// Учётная запись человека: локальная или домена (S-1-5-21-…), Microsoft Entra ID (S-1-12-1-…).
pub fn person(sid: &str) -> Result<&str, String> {
    ["S-1-5-21-", "S-1-12-1-"]
        .iter()
        .find_map(|prefix| sid.strip_prefix(prefix))
        .filter(|rest| {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || byte == b'-')
        })
        .map(|_| sid)
        .ok_or_else(|| format!("SID {sid}"))
}

pub fn inside(path: &str, folder: &str) -> bool {
    let lower = |text: &str| PathBuf::from(text.to_lowercase());
    let path = lower(path);
    path.starts_with(lower(folder))
        && !path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
}

/// Запустить себя с правами администратора и дождаться ответа. Пока человек читает окно UAC, файл программы держится
/// открытым: подменить её между проверкой и запуском нельзя. Срока у самого окна нет: ответ человека не теряется.
pub fn ask(job: &str, encoded: &str) -> Result<i32, Refusal> {
    let program = std::env::current_exe()?;
    let _held = OpenOptions::new()
        .read(true)
        .share_mode(SHARE_READ)
        .open(&program)
        .map_err(|error| Refusal::here(format!("{}: {error}", program.display())))?;
    let file = HSTRING::from(program.as_path());
    let parameters = HSTRING::from(format!("{job} {encoded}"));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: PCWSTR(parameters.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    let mut code = 0;
    // SAFETY: структура и её строки живы до конца вызова; дескриптор процесса — наш и закроется вместе с программой.
    let done = unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .and_then(|()| ShellExecuteExW(&raw mut info))
            .and_then(|()| {
                if WaitForSingleObject(info.hProcess, WORK_MS) != WAIT_OBJECT_0 {
                    return Err(ERROR_TIMEOUT.to_hresult().into());
                }
                GetExitCodeProcess(info.hProcess, &raw mut code)
            })
    };
    match done {
        Ok(()) if code == 0 => Ok(0),
        Ok(()) => Err(Refusal {
            code: code.cast_signed(),
            text: format!("as administrator: exit code 0x{code:08X}"),
        }),
        Err(error) if error.code() == ERROR_CANCELLED.to_hresult() => Ok(ERROR_CANCELLED.0 as i32),
        Err(error) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests {
    use windows::core::HRESULT;

    use super::*;

    #[test]
    fn a_plan_is_short_hexadecimal_json() {
        assert_eq!(read::<Vec<u8>>(&hex("[7]")).unwrap(), [7]);
        for bad in [
            String::new(),
            "zz".into(),
            "7".into(),
            "яя".into(),
            "7b".repeat(LIMIT),
            hex("{"),
        ] {
            assert!(read::<Vec<u8>>(&bad).is_err(), "{}", bad.len());
        }
    }

    #[test]
    fn only_a_person() {
        assert!(person("S-1-12-1-1-2-3-4").is_ok());
        for sid in ["S-1-5-18", "S-1-5-21-", "S-1-5-21-1</UserId>", "S-1-1-0"] {
            assert!(person(sid).is_err(), "{sid}");
        }
    }

    #[test]
    fn other_options_are_not_jobs() {
        let others: [&[&str]; 4] = [
            &[],
            &["--check"],
            &["some/shell", "--tasks"],
            &["--make-folder-as-admin", "x"],
        ];
        for args in others {
            assert_eq!(run(args.iter().map(OsString::from)), None);
        }
        for job in ["--tasks", "--folder", "--folder-as-admin", "--make-folder"] {
            assert_eq!(
                run([job, "00"].iter().map(OsString::from)),
                Some(BAD_PLAN),
                "{job}"
            );
        }
    }

    #[test]
    fn the_exit_code_says_why() {
        let denied = 0x8007_0005_u32.cast_signed();
        let refused = windows::core::Error::from(HRESULT(denied));
        assert_eq!(Refusal::from(refused).code, denied);
        assert_eq!(Refusal::from(io::Error::from_raw_os_error(5)).code, denied);
        assert_eq!(Refusal::plan(String::new()).code, BAD_PLAN);
    }
}
