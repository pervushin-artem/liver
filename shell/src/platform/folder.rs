//! Папка Liver при установке (install/package/windows.iss): новая и открытая только этому человеку — в ней будут токены
//! и переписка, а папку программ читают все. `Liver.exe --make-folder <путь>` создаёт её сама, а где Windows без прав
//! администратора не даёт — просит их (`admin`): копия с правами получает `--folder <план>`.
//!
//! С правами создаётся только новая папка: ни прав, ни содержимого у существующей программа не меняет. Папка Windows и
//! имена `*.local` закрыты: там чужая папка подменяла бы библиотеки системных программ.

use std::fs;
use std::path::{Component, Path, PathBuf, Prefix};

use serde::Deserialize;
use serde_json::json;
use windows::Win32::Foundation::{CloseHandle, E_ACCESSDENIED, HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    TokenUser,
};
use windows::Win32::Storage::FileSystem::CreateDirectoryW;
use windows::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::core::{HSTRING, PWSTR};

use super::admin::{self, Refusal, Work, hex, inside, person, plain, read};

pub const JOB: &str = "--folder";
pub const MAKE: &str = "--make-folder";
/// Место остаётся и файлам внутри: предел пути у многих программ — 260 знаков.
const LONGEST: usize = 200;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    path: String,
    /// Чья папка.
    sid: String,
}

/// Просьба установщика. Папка уже есть — менять в ней нечего.
pub fn make(path: &str) -> Result<i32, Refusal> {
    let path = place(path).map_err(Refusal::plan)?;
    if path.exists() {
        return Ok(0);
    }
    let sid = own_sid()?;
    match create(path, &sid) {
        Err(error) if error.code == E_ACCESSDENIED.0 => {
            admin::ask(JOB, &hex(&json!({ "path": path, "sid": sid }).to_string()))
        }
        made => made.map(|()| 0),
    }
}

pub fn check(_program: &Path, encoded: &str) -> Result<Work, Refusal> {
    let plan: Plan = read(encoded).map_err(Refusal::plan)?;
    place(&plan.path).map_err(Refusal::plan)?;
    person(&plan.sid).map_err(Refusal::plan)?;
    Ok(Box::new(move || create(Path::new(&plan.path), &plan.sid)))
}

/// Полный путь на диске с буквой и без того, что Windows прочла бы иначе.
fn place(path: &str) -> Result<&Path, String> {
    let wrong = || format!("folder {path:?}");
    plain(path)?;
    let found = Path::new(path);
    let mut parts = found.components();
    let on_disk = matches!(parts.next(), Some(Component::Prefix(disk)) if matches!(disk.kind(), Prefix::Disk(_)))
        && matches!(parts.next(), Some(Component::RootDir));
    let names = parts
        .map(|part| match part {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(wrong)?;
    let fits = |name: &&str| {
        !name.ends_with(['.', ' '])
            && !name.contains(['<', '>', ':', '|', '?', '*'])
            && !name.to_lowercase().ends_with(".local")
    };
    if on_disk && !names.is_empty() && names.iter().all(fits) && path.chars().count() <= LONGEST {
        Ok(found)
    } else {
        Err(wrong())
    }
}

/// Создать папку сразу закрытой: между созданием и правами её никто не прочтёт.
fn create(path: &Path, sid: &str) -> Result<(), Refusal> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(Refusal::plan(format!("folder {}", path.display())));
    };
    // И до создания промежуточных папок, и после: ссылка на пути увела бы в другое место.
    if let Some(known) = parent.ancestors().find(|dir| dir.exists()) {
        outside_windows(known)?;
    }
    fs::create_dir_all(parent)?;
    let target = HSTRING::from(outside_windows(parent)?.join(name).as_path());
    let rights = HSTRING::from(format!(
        "D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
    ));
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    // SAFETY: строки живы до конца вызовов; память описания прав освобождается после последнего, кому она нужна.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &rights,
            SDDL_REVISION_1,
            &raw mut descriptor,
            None,
        )?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            ..Default::default()
        };
        let made = CreateDirectoryW(&target, Some(&raw const attributes));
        LocalFree(Some(HLOCAL(descriptor.0)));
        made?;
    }
    Ok(())
}

/// Настоящий путь существующей папки, если это не папка Windows и не внутри неё.
fn outside_windows(dir: &Path) -> Result<PathBuf, Refusal> {
    let mut buffer = [0; 300];
    // SAFETY: функция пишет не больше, чем помещается в переданный ей буфер.
    let length = unsafe { GetSystemWindowsDirectoryW(Some(&mut buffer)) } as usize;
    let windows = buffer
        .get(..length)
        .filter(|name| !name.is_empty())
        .map(String::from_utf16_lossy)
        .ok_or_else(|| Refusal::here("the Windows folder is unknown"))?;
    let (real, windows) = (dir.canonicalize()?, Path::new(&windows).canonicalize()?);
    if inside(&real.to_string_lossy(), &windows.to_string_lossy()) {
        return Err(Refusal::plan(format!(
            "{} is in the Windows folder",
            real.display()
        )));
    }
    Ok(real)
}

/// Кто запустил эту программу.
fn own_sid() -> Result<String, Refusal> {
    // u64 — ради выравнивания TOKEN_USER; самому SID хватает 68 байт.
    let mut buffer = [0_u64; 16];
    let (mut token, mut length) = (HANDLE::default(), 0);
    let mut text = PWSTR::null();
    // SAFETY: буфер выровнен и живёт дольше указателей в него; строку и дескриптор, которые дала система, возвращаем ей.
    let sid = unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut token)?;
        let known = GetTokenInformation(
            token,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            size_of_val(&buffer) as u32,
            &raw mut length,
        );
        CloseHandle(token)?;
        known?;
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        ConvertSidToStringSidW(user.User.Sid, &raw mut text)?;
        let sid = text.to_string();
        LocalFree(Some(HLOCAL(text.0.cast())));
        sid.map_err(Refusal::here)?
    };
    person(&sid).map_err(Refusal::here)?;
    Ok(sid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_full_plain_path() {
        for path in [r"C:\Program Files\Liver", r"d:\Мои программы\It's Liver"] {
            assert!(place(path).is_ok(), "{path}");
        }
        for path in [
            "",
            r"C:\",
            r"C:Liver",
            r"\Liver",
            "Liver",
            r"\\server\share\Liver",
            r"\\?\C:\Liver",
            r"C:\Program Files\..\Liver",
            r"C:\Liver\file:stream",
            r"C:\Liver.",
            r"C:\Liver ",
            r"C:\a\consent.exe.LOCAL",
            r"C:\a\b.local\Liver",
            "C:\\a\"b",
            &format!(r"C:\{}", "a".repeat(LONGEST)),
        ] {
            assert!(place(path).is_err(), "{path}");
        }
    }

    #[test]
    fn never_in_the_windows_folder() {
        let windows = std::env::var("SystemRoot").unwrap();
        for dir in [windows.to_uppercase(), format!(r"{windows}\System32")] {
            let refused = outside_windows(Path::new(&dir)).unwrap_err();
            assert!(refused.text.contains("Windows folder"), "{}", refused.text);
            let path = Path::new(&dir).join("liver-test-new").join("Liver");
            assert!(create(&path, "S-1-5-21-1").is_err());
            assert!(!path.parent().unwrap().exists());
        }
        assert!(outside_windows(&std::env::temp_dir()).is_ok());
    }

    #[test]
    fn a_plan_is_exactly_a_path_and_a_person() {
        let check = |text: &str| check(Path::new("x"), &hex(text)).map(drop);
        assert!(check(r#"{"path":"C:\\Liver","sid":"S-1-5-21-1"}"#).is_ok());
        for bad in [
            r#"{"path":"C:\\Liver"}"#,
            r#"{"path":"C:\\Liver","sid":"S-1-1-0"}"#,
            r#"{"path":"Liver","sid":"S-1-5-21-1"}"#,
            r#"{"path":"C:\\Liver","sid":"S-1-5-21-1","run":"cmd"}"#,
        ] {
            assert!(check(bad).is_err(), "{bad}");
        }
    }
}
