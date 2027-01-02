//! Задачи Планировщика заданий, которыми Liver запускается с правами администратора (console-core/elevation.mjs):
//! `Liver.exe --tasks <план>` создаёт и удаляет их сама, `--tasks-as-admin <план>` — то же с правами: человек видит
//! одно окно UAC, и названа в нём эта программа.
//!
//! План — JSON в шестнадцатеричной записи внутри командной строки: файл человека любая его программа подменила бы,
//! пока он отвечает в окне UAC. В плане нет ни команды, ни определения задачи: она запускает только программу из
//! папки desktop этой копии Liver, в папке задач `\Liver\`, и всё остальное о ней — здесь. Остаётся то, что вся
//! папка Liver открыта этому человеку на запись (docs/БЕЗОПАСНОСТЬ.md, «Обход UAC»).

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use windows::Win32::Foundation::{
    ERROR_CANCELLED, ERROR_FILE_NOT_FOUND, ERROR_TIMEOUT, WAIT_OBJECT_0,
};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
};
use windows::Win32::System::LibraryLoader::{
    LOAD_LIBRARY_SEARCH_SYSTEM32, SetDefaultDllDirectories,
};
use windows::Win32::System::TaskScheduler::{
    ITaskService, TASK_CREATE_OR_UPDATE, TASK_LOGON_INTERACTIVE_TOKEN, TaskScheduler,
};
use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Shell::{
    SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
use windows::core::{BSTR, HSTRING, PCWSTR, w};

use crate::log;
use crate::options::HOST_FILE;

const FOLDER: &str = r"\Liver\";
/// С ним программу запускает задача (src/options.rs, desktop/main.mjs).
const VIA_TASK: &str = "--liver-via-task";
/// Предел командной строки Windows — 32 767 знаков; плану хватает и четверти.
const LIMIT: usize = 16 * 1024;
/// Другим программам — только читать: ни записать, ни переименовать, ни удалить.
const SHARE_READ: u32 = 1;
/// Коды выхода, которые ждёт console-core/platform/elevation.mjs; прочие — код ошибки Windows (HRESULT) как есть.
const FAILED: i32 = 1;
const BAD_PLAN: i32 = 2;
/// Человек уже ответил «Да»: создать задачи — доли секунды, дольше — Планировщик завис.
const WORK_MS: u32 = 60_000;

/// Почему не вышло: код выхода и строка в stderr.
#[derive(Debug)]
struct Refusal {
    code: i32,
    text: String,
}

impl Refusal {
    fn plan(text: String) -> Self {
        Self {
            code: BAD_PLAN,
            text,
        }
    }

    fn here(text: impl ToString) -> Self {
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

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    create: Vec<Task>,
    remove: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Task {
    name: String,
    /// Чья задача.
    sid: String,
    program: String,
    /// С наивысшими правами.
    highest: bool,
    /// Запуск при входе этого человека в Windows, значком.
    logon: bool,
    enabled: bool,
    description: String,
}

/// Код выхода, если просят задачи, а не окно: 0 — сделано, 1223 — человек ответил «Нет» в окне UAC, 2 — негодный план,
/// прочее — код ошибки Windows. У копии с правами он один и говорит, почему не вышло: её stderr не слышен.
pub fn run(mut args: impl Iterator<Item = OsString>) -> Option<i32> {
    let as_admin = match args.next()?.to_str()? {
        "--tasks" => false,
        "--tasks-as-admin" => true,
        _ => return None,
    };
    let encoded = args.next().and_then(|plan| plan.into_string().ok());
    Some(
        work(as_admin, &encoded.unwrap_or_default()).unwrap_or_else(|error| {
            log::line(format_args!("tasks: {}", error.text));
            error.code
        }),
    )
}

fn work(as_admin: bool, encoded: &str) -> Result<i32, Refusal> {
    let program = std::env::current_exe().map_err(Refusal::here)?;
    let folder = app_folder(&program)
        .ok_or_else(|| Refusal::here("the program is not inside a Liver folder"))?;
    let plan = read(encoded).map_err(Refusal::plan)?;
    // До окна UAC: о негодном плане человека не спрашивают.
    let definitions = plan
        .create
        .iter()
        .map(|task| Ok((leaf(&task.name)?, definition(task, &folder)?)))
        .collect::<Result<Vec<_>, String>>()
        .map_err(Refusal::plan)?;
    let extra = plan
        .remove
        .iter()
        .map(|name| leaf(name))
        .collect::<Result<Vec<_>, _>>()
        .map_err(Refusal::plan)?;
    if as_admin {
        return ask(&program, encoded);
    }
    apply(&definitions, &extra)?;
    Ok(0)
}

fn read(encoded: &str) -> Result<Plan, String> {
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

/// Папка desktop копии Liver, в которой лежит эта программа: одна она и бывает в задаче.
fn app_folder(program: &Path) -> Option<PathBuf> {
    program
        .ancestors()
        .skip(1)
        .find(|dir| dir.join("shell").join(HOST_FILE).is_file())
        .map(|dir| dir.join("desktop"))
}

/// Имя в папке задач Liver: только то, что даёт taskNames (console-core/platform/elevation.mjs).
fn leaf(name: &str) -> Result<&str, String> {
    name.strip_prefix(FOLDER)
        .filter(|leaf| {
            (1..=80).contains(&leaf.len())
                && leaf
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        .ok_or_else(|| format!("task name {name}"))
}

/// Строка для командной строки задачи: кавычка или управляющий знак её разорвали бы.
fn plain(text: &str) -> Result<&str, String> {
    if text
        .chars()
        .any(|letter| letter.is_control() || letter == '"')
    {
        return Err(format!("control character or quote: {text:?}"));
    }
    Ok(text)
}

/// Учётная запись человека: локальная или домена (S-1-5-21-…), Microsoft Entra ID (S-1-12-1-…).
fn person(sid: &str) -> Result<&str, String> {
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

fn inside(program: &str, folder: &str) -> bool {
    let lower = |text: &str| PathBuf::from(text.to_lowercase());
    let program = lower(program);
    program.starts_with(lower(folder))
        && !program
            .components()
            .any(|part| matches!(part, Component::ParentDir))
}

fn escaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for letter in text.chars() {
        match letter {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(letter),
        }
    }
    out
}

/// Определение задачи, схема 1.2. Без предела времени (иначе задача снимается через 72 часа), с обычным приоритетом
/// (иначе 7 — ниже обычного, его унаследовали бы агенты), копии параллельно: второй запуск значком должен дойти до
/// открытой программы.
fn definition(task: &Task, folder: &Path) -> Result<String, String> {
    let folder = plain(folder.to_str().ok_or("folder is not Unicode")?)?;
    let program = plain(&task.program)?;
    if !inside(program, folder) {
        return Err(format!("{program} is not in {folder}"));
    }
    // Не для командной строки: кавычки в нём можно.
    if task.description.chars().any(char::is_control) {
        return Err(format!("control character: {:?}", task.description));
    }
    let sid = person(&task.sid)?;
    let level = if task.highest {
        "HighestAvailable"
    } else {
        "LeastPrivilege"
    };
    let mut arguments = format!("\"{folder}\"");
    let mut triggers = String::new();
    if task.logon {
        arguments.push_str(" --hidden");
        triggers = format!(
            "<LogonTrigger><Enabled>true</Enabled><UserId>{sid}</UserId><Delay>PT5S</Delay></LogonTrigger>"
        );
    }
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Author>Liver</Author><Description>{description}</Description></RegistrationInfo>
  <Triggers>{triggers}</Triggers>
  <Principals><Principal id="Author"><UserId>{sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>{level}</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>{enabled}</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>{program}</Command><Arguments>{arguments}</Arguments><WorkingDirectory>{folder}</WorkingDirectory></Exec>
  </Actions>
</Task>
"#,
        description = escaped(&task.description),
        enabled = task.enabled,
        program = escaped(program),
        arguments = escaped(&format!("{arguments} {VIA_TASK}")),
        folder = escaped(folder),
    ))
}

/// Создать (или заменить) и удалить задачи правами этого процесса.
fn apply(definitions: &[(&str, String)], extra: &[&str]) -> windows::core::Result<()> {
    let none = VARIANT::default();
    // SAFETY: COM — в этом потоке и до конца процесса; строки и пустые значения живы до конца каждого вызова.
    unsafe {
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)?;
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let service: ITaskService = CoCreateInstance(&TaskScheduler, None, CLSCTX_INPROC_SERVER)?;
        service.Connect(&none, &none, &none, &none)?;
        let home = match service.GetFolder(&BSTR::from(FOLDER.trim_end_matches('\\'))) {
            Ok(home) => home,
            Err(_) => service
                .GetFolder(&BSTR::from(r"\"))?
                .CreateFolder(&BSTR::from(FOLDER.trim_matches('\\')), &none)?,
        };
        for (name, xml) in definitions {
            home.RegisterTask(
                &BSTR::from(*name),
                &BSTR::from(xml.as_str()),
                TASK_CREATE_OR_UPDATE.0,
                &none,
                &none,
                TASK_LOGON_INTERACTIVE_TOKEN,
                &none,
            )?;
        }
        for name in extra {
            // Задачи уже нет — не ошибка.
            if let Err(error) = home.DeleteTask(&BSTR::from(*name), 0)
                && error.code() != ERROR_FILE_NOT_FOUND.to_hresult()
            {
                return Err(error);
            }
        }
    }
    Ok(())
}

/// Запустить себя с правами администратора и дождаться ответа. Пока человек читает окно UAC, файл программы держится
/// открытым: подменить её между проверкой и запуском нельзя. Срока у самого окна нет: ответ человека не теряется.
fn ask(program: &Path, encoded: &str) -> Result<i32, Refusal> {
    let _held = OpenOptions::new()
        .read(true)
        .share_mode(SHARE_READ)
        .open(program)
        .map_err(|error| Refusal::here(format!("{}: {error}", program.display())))?;
    let file = HSTRING::from(program);
    let parameters = HSTRING::from(format!("--tasks {encoded}"));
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

    const FOLDER: &str = r"C:\Program Files\Liver\app\desktop";

    fn task() -> Task {
        Task {
            name: r"\Liver\Liver-a".into(),
            sid: "S-1-5-21-1-2-3-1001".into(),
            program: format!(r"{FOLDER}\node_modules\electron\dist\electron.exe"),
            highest: true,
            logon: false,
            enabled: true,
            description: "Liver & <co>".into(),
        }
    }

    fn define(change: impl FnOnce(&mut Task)) -> Result<String, String> {
        let mut task = task();
        change(&mut task);
        definition(&task, Path::new(FOLDER))
    }

    #[test]
    fn a_task_runs_liver_in_the_session_of_this_person() {
        let xml = define(|_| ()).unwrap();
        for part in [
            "<RunLevel>HighestAvailable</RunLevel>",
            "<LogonType>InteractiveToken</LogonType>",
            "<MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>",
            "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
            "<Priority>4</Priority>",
            "<Triggers></Triggers>",
            "Liver &amp; &lt;co&gt;",
            r"<Arguments>&quot;C:\Program Files\Liver\app\desktop&quot; --liver-via-task</Arguments>",
        ] {
            assert!(xml.contains(part), "{part}");
        }
        let logon = define(|task| {
            task.logon = true;
            task.highest = false;
            task.enabled = false;
        })
        .unwrap();
        for part in [
            "<LogonTrigger><Enabled>true</Enabled><UserId>S-1-5-21-1-2-3-1001</UserId>",
            "<RunLevel>LeastPrivilege</RunLevel>",
            "--hidden --liver-via-task",
            "<Enabled>false</Enabled>",
        ] {
            assert!(logon.contains(part), "{part}");
        }
    }

    #[test]
    fn nothing_but_liver_gets_into_a_task() {
        for program in [
            r"C:\Windows\System32\cmd.exe",
            r"C:\Program Files\Liver\app\desktop\..\other.exe",
            r"C:\Program Files\Liver\app\desktop2\electron.exe",
            "C:\\Program Files\\Liver\\app\\desktop\\a\".exe",
        ] {
            assert!(
                define(|task| task.program = program.into()).is_err(),
                "{program}"
            );
        }
        assert!(define(|task| task.program = task.program.to_uppercase()).is_ok());
        for sid in ["S-1-5-18", "S-1-5-21-", "S-1-5-21-1</UserId>"] {
            assert!(define(|task| task.sid = sid.into()).is_err(), "{sid}");
        }
        assert!(define(|task| task.description = "a\u{1}".into()).is_err());
        assert_eq!(leaf(r"\Liver\Liver-a-logon"), Ok("Liver-a-logon"));
        for name in [
            r"\Other\x",
            "Liver-a",
            r"\Liver\",
            r"\Liver\a\b",
            r"\Liver\..",
            r"\Liver\a b",
        ] {
            assert!(leaf(name).is_err(), "{name}");
        }
    }

    #[test]
    fn a_plan_is_exactly_create_and_remove() {
        let hex = |text: &str| {
            text.bytes()
                .fold(String::new(), |out, byte| out + &format!("{byte:02x}"))
        };
        let plan = read(&hex(r#"{"create":[],"remove":["\\Liver\\Liver-a"]}"#)).unwrap();
        assert_eq!(plan.remove, [r"\Liver\Liver-a"]);
        for bad in [
            String::new(),
            "zz".into(),
            "7".into(),
            "яя".into(),
            "7b".repeat(LIMIT),
            hex(r#"{"create":[],"remove":[],"run":"cmd"}"#),
            hex(r#"{"create":[]}"#),
        ] {
            assert!(read(&bad).is_err(), "{}", bad.len());
        }
    }

    #[test]
    fn other_options_are_not_about_tasks() {
        let others: [&[&str]; 3] = [&[], &["--check"], &["some/shell", "--tasks"]];
        for args in others {
            assert_eq!(run(args.iter().map(OsString::from)), None);
        }
        assert_eq!(
            run(["--tasks", "00"].iter().map(OsString::from)),
            Some(BAD_PLAN)
        );
    }

    #[test]
    fn the_exit_code_says_why() {
        let refused = windows::core::Error::from(HRESULT(0x8007_0005_u32.cast_signed()));
        assert_eq!(Refusal::from(refused).code, 0x8007_0005_u32.cast_signed());
        assert_eq!(Refusal::plan(String::new()).code, BAD_PLAN);
    }
}
