//! Ресурсы программы Windows: значок и имя «Liver» — их показывает и окно UAC (src/platform/tasks.rs).

// Указания сборке Cargo читает из stdout.
#![allow(clippy::print_stdout)]

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=build.rs");
    #[cfg(windows)]
    {
        const ICON: &str = "../desktop/icon.ico";
        // Программе без своего манифеста Windows берёт чужой: Liver.exe.manifest или папку Liver.exe.local рядом с ней,
        // а они подменяют и системные библиотеки. Остальное в нём — как у программы без манифеста: масштаб экрана
        // выбирает tao.
        const MANIFEST: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security>
  </trustInfo>
</assembly>
"#;
        println!("cargo:rerun-if-changed={ICON}");
        winresource::WindowsResource::new()
            .set_icon(ICON)
            .set_manifest(MANIFEST)
            .set("FileDescription", "Liver")
            .set("ProductName", "Liver")
            .set("InternalName", "Liver")
            .set("OriginalFilename", "Liver.exe")
            .compile()?;
        // Библиотеки — только из System32: рядом с программой их мог бы подложить кто угодно, а она бывает и с
        // правами администратора.
        println!("cargo:rustc-link-arg-bins=/DEPENDENTLOADFLAG:0x800");
    }
    Ok(())
}
