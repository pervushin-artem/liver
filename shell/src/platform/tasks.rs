//! Задачи Планировщика заданий, которыми Liver запускается с правами администратора (console-core/elevation.mjs):
//! `Liver.exe --tasks <план>` создаёт и удаляет их сама, `--tasks-as-admin <план>` — то же с правами (`admin`).
//!
//! В плане нет ни команды, ни определения задачи: она запускает только программу из папки desktop этой копии Liver, в
//! папке задач `\Liver\`, и всё остальное о ней — здесь. Остаётся то, что вся папка Liver открыта этому человеку на
//! запись (docs/БЕЗОПАСНОСТЬ.md, «Обход UAC»).

use std::path::{Path, PathBuf};

use serde::Deserialize;
use windows::Win32::Foundation::ERROR_FILE_NOT_FOUND;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
};
use windows::Win32::System::LibraryLoader::{
    LOAD_LIBRARY_SEARCH_SYSTEM32, SetDefaultDllDirectories,
};
use windows::Win32::System::TaskScheduler::{
    ITaskService, TASK_CREATE_OR_UPDATE, TASK_LOGON_INTERACTIVE_TOKEN, TaskScheduler,
};
use windows::Win32::System::Variant::VARIANT;
use windows::core::BSTR;

use super::admin::{Refusal, Work, inside, person, plain, read};
use crate::options::HOST_FILE;

pub const JOB: &str = "--tasks";
const FOLDER: &str = r"\Liver\";
/// С ним программу запускает задача (src/options.rs, desktop/main.mjs).
const VIA_TASK: &str = "--liver-via-task";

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

pub fn check(program: &Path, encoded: &str) -> Result<Work, Refusal> {
    let folder = app_folder(program)
        .ok_or_else(|| Refusal::here("the program is not inside a Liver folder"))?;
    let plan: Plan = read(encoded).map_err(Refusal::plan)?;
    let definitions = plan
        .create
        .iter()
        .map(|task| Ok((leaf(&task.name)?.to_owned(), definition(task, &folder)?)))
        .collect::<Result<Vec<_>, String>>()
        .map_err(Refusal::plan)?;
    let extra = plan
        .remove
        .iter()
        .map(|name| leaf(name).map(str::to_owned))
        .collect::<Result<Vec<_>, _>>()
        .map_err(Refusal::plan)?;
    Ok(Box::new(move || Ok(apply(&definitions, &extra)?)))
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
fn apply(definitions: &[(String, String)], extra: &[String]) -> windows::core::Result<()> {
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
                &BSTR::from(name.as_str()),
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
            if let Err(error) = home.DeleteTask(&BSTR::from(name.as_str()), 0)
                && error.code() != ERROR_FILE_NOT_FOUND.to_hresult()
            {
                return Err(error);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::admin::hex;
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
        let plan: Plan = read(&hex(r#"{"create":[],"remove":["\\Liver\\Liver-a"]}"#)).unwrap();
        assert_eq!(plan.remove, [r"\Liver\Liver-a"]);
        for bad in [
            r#"{"create":[],"remove":[],"run":"cmd"}"#,
            r#"{"create":[]}"#,
        ] {
            assert!(read::<Plan>(&hex(bad)).is_err(), "{bad}");
        }
    }
}
