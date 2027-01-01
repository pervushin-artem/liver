//! Командная строка: `liver-shell [<папка shell>] [--hidden] [--liver-via-task]` или
//! `liver-shell --check` (src/check.rs). Папку первым аргументом передаёт и задача Планировщика заданий Windows (console-core/platform/elevation.mjs).

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Имя файла решений в папке оболочки.
pub const HOST_FILE: &str = "host.mjs";

/// Просят проверить программу, а не открыть окно. С чем-то ещё `--check` — незнакомый параметр.
pub fn wants_check(args: impl Iterator<Item = OsString>) -> bool {
    args.eq(["--check"])
}

#[derive(Debug, PartialEq, Eq)]
pub struct Options {
    /// Папка с `host.mjs`.
    pub folder: PathBuf,
    /// Запуск значком в трее, без окна.
    pub hidden: bool,
    /// Запуск сделала задача Планировщика заданий.
    pub via_task: bool,
}

impl Options {
    /// `program` — путь этой программы: без папки в аргументах `host.mjs` ищется над ней.
    pub fn parse(
        args: impl Iterator<Item = OsString>,
        program: Option<PathBuf>,
    ) -> Result<Self, String> {
        let (mut folder, mut hidden, mut via_task) = (None, false, false);
        for arg in args {
            match arg.to_str() {
                Some("--hidden") => hidden = true,
                Some("--liver-via-task") => via_task = true,
                Some(flag) if flag.starts_with("--") => {
                    return Err(format!("unknown option {flag}"));
                }
                _ if folder.is_none() => folder = Some(PathBuf::from(arg)),
                _ => return Err("more than one folder".into()),
            }
        }
        let folder = match folder {
            Some(folder) => folder,
            None => program
                .as_deref()
                .and_then(|program| {
                    program
                        .ancestors()
                        .skip(1)
                        .find(|dir| dir.join(HOST_FILE).is_file())
                        .map(Path::to_path_buf)
                })
                .ok_or_else(|| format!("{HOST_FILE} is not found above the program"))?,
        };
        Ok(Self {
            folder,
            hidden,
            via_task,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Options, String> {
        Options::parse(args.iter().map(OsString::from), None)
    }

    #[test]
    fn folder_and_flags_in_any_order() {
        let options = parse(&["--hidden", "some/shell", "--liver-via-task"]).unwrap();
        assert_eq!(
            options,
            Options {
                folder: "some/shell".into(),
                hidden: true,
                via_task: true
            }
        );
    }

    #[test]
    fn check_stands_alone() {
        let asked = |args: &[&str]| wants_check(args.iter().map(OsString::from));
        assert!(asked(&["--check"]));
        assert!(!asked(&[]));
        assert!(!asked(&["--check", "--hidden"]));
        assert!(parse(&["shell", "--check"]).is_err());
    }

    #[test]
    fn unknown_flag_second_folder_and_no_folder_are_errors() {
        assert!(parse(&["shell", "--what"]).is_err());
        assert!(parse(&["shell", "other"]).is_err());
        assert!(parse(&[]).is_err());
    }

    #[test]
    fn without_a_folder_host_is_found_above_the_program() {
        let program = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/release/liver-shell");
        let options = Options::parse(std::iter::empty(), Some(program)).unwrap();
        assert_eq!(options.folder, Path::new(env!("CARGO_MANIFEST_DIR")));
    }
}
