//! Ресурсы программы Windows: значок и имя «Liver» — их показывает и окно UAC (src/platform/tasks.rs).

// Указания сборке Cargo читает из stdout.
#![allow(clippy::print_stdout)]

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=build.rs");
    #[cfg(windows)]
    {
        const ICON: &str = "../desktop/icon.ico";
        println!("cargo:rerun-if-changed={ICON}");
        winresource::WindowsResource::new()
            .set_icon(ICON)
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
