//! Меню из ответа Node (`reply::Item`) и рисунки значков.

use tray_icon::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};

use crate::reply::{Item, MenuColumn, Role};

pub fn menu(items: &[Item]) -> Result<Menu, String> {
    let menu = Menu::new();
    for item in items {
        menu.append(&*entry(item))
            .map_err(|error| error.to_string())?;
    }
    Ok(menu)
}

/// Строка меню программы.
pub fn bar<'a>(columns: impl IntoIterator<Item = &'a MenuColumn>) -> Result<Menu, String> {
    let bar = Menu::new();
    for column in columns {
        let submenu = Submenu::new(&column.label, true);
        for item in column.items.iter() {
            submenu
                .append(&*entry(item))
                .map_err(|error| error.to_string())?;
        }
        bar.append(&submenu).map_err(|error| error.to_string())?;
    }
    Ok(bar)
}

fn entry(item: &Item) -> Box<dyn IsMenuItem> {
    match item {
        Item::Separator => Box::new(PredefinedMenuItem::separator()),
        Item::Action { id, label } => Box::new(MenuItem::with_id(id.as_str(), label, true, None)),
        // Пункт системы недоступным не сделать — вместо него обычный неактивный.
        Item::Role {
            label,
            enabled: false,
            ..
        } => Box::new(MenuItem::new(label, false, None)),
        Item::Role { role, label, .. } => Box::new(predefined(*role, label)),
    }
}

fn predefined(role: Role, label: &str) -> PredefinedMenuItem {
    let label = Some(label);
    match role {
        Role::About => PredefinedMenuItem::about(label, None),
        Role::Hide => PredefinedMenuItem::hide(label),
        Role::HideOthers => PredefinedMenuItem::hide_others(label),
        Role::Unhide => PredefinedMenuItem::show_all(label),
        Role::Quit => PredefinedMenuItem::quit(label),
        Role::Undo => PredefinedMenuItem::undo(label),
        Role::Redo => PredefinedMenuItem::redo(label),
        Role::Cut => PredefinedMenuItem::cut(label),
        Role::Copy => PredefinedMenuItem::copy(label),
        Role::Paste => PredefinedMenuItem::paste(label),
        Role::SelectAll => PredefinedMenuItem::select_all(label),
        Role::Minimize => PredefinedMenuItem::minimize(label),
        Role::Close => PredefinedMenuItem::close_window(label),
    }
}

/// Рисунок PNG (RGBA, 8 бит) — точки, ширина, высота.
fn picture(png: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let mut reader = png::Decoder::new(std::io::Cursor::new(png))
        .read_info()
        .map_err(|error| error.to_string())?;
    let mut pixels = vec![0; reader.output_buffer_size().ok_or("picture is too big")?];
    let info = reader
        .next_frame(&mut pixels)
        .map_err(|error| error.to_string())?;
    if (info.color_type, info.bit_depth) != (png::ColorType::Rgba, png::BitDepth::Eight) {
        return Err("picture is not RGBA".into());
    }
    pixels.truncate(info.buffer_size());
    Ok((pixels, info.width, info.height))
}

pub fn tray_icon() -> Result<tray_icon::Icon, String> {
    let (pixels, width, height) = picture(include_bytes!("../../desktop/tray.png"))?;
    tray_icon::Icon::from_rgba(pixels, width, height).map_err(|error| error.to_string())
}

pub fn window_icon() -> Result<tao::window::Icon, String> {
    let (pixels, width, height) = picture(include_bytes!("../../desktop/icon.png"))?;
    tao::window::Icon::from_rgba(pixels, width, height).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_are_readable() {
        tray_icon().unwrap();
        window_icon().unwrap();
    }
}
