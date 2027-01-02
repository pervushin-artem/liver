//! Где открыться окну: посередине экрана и не больше него.

use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::monitor::MonitorHandle;
use tao::window::Window;

use crate::reply::WindowSize;

/// Сколько высоты экрана остаётся панели задач, строке меню и рамке окна.
const SPARE_HEIGHT: f64 = 90.0;

#[derive(Debug, Clone, Copy)]
struct Area {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

impl Area {
    fn meets(&self, other: &Self) -> bool {
        let overlap = |from: i32, length: u32, other_from: i32, other_length: u32| {
            i64::from(from) < i64::from(other_from) + i64::from(other_length)
                && i64::from(other_from) < i64::from(from) + i64::from(length)
        };
        overlap(
            self.position.x,
            self.size.width,
            other.position.x,
            other.size.width,
        ) && overlap(
            self.position.y,
            self.size.height,
            other.position.y,
            other.size.height,
        )
    }
}

impl From<&MonitorHandle> for Area {
    fn from(monitor: &MonitorHandle) -> Self {
        Self {
            position: monitor.position(),
            size: monitor.size(),
        }
    }
}

/// Размер и место окна на экране с масштабом `scale`.
fn middle(
    wanted: &WindowSize,
    screen: Area,
    scale: f64,
) -> (LogicalSize<f64>, PhysicalPosition<i32>) {
    let (screen_width, screen_height) = (
        f64::from(screen.size.width) / scale,
        f64::from(screen.size.height) / scale - SPARE_HEIGHT,
    );
    let width = wanted.width.min(screen_width).max(wanted.min_width);
    let height = wanted.height.min(screen_height).max(wanted.min_height);
    let gap = |free: f64| (free.max(0.0) / 2.0 * scale).round() as i32;
    (
        LogicalSize::new(width, height),
        PhysicalPosition::new(
            screen.position.x + gap(screen_width - width),
            screen.position.y + gap(screen_height - height),
        ),
    )
}

/// Поставить окно посередине главного экрана. Wayland места окна не даёт — там его выбирает рабочий стол.
pub fn settle(window: &Window, wanted: &WindowSize) {
    let Some(monitor) = window
        .primary_monitor()
        .or_else(|| window.available_monitors().next())
    else {
        return;
    };
    let (size, position) = middle(wanted, Area::from(&monitor), monitor.scale_factor());
    // Размер — после первого места: у этого экрана может быть другой масштаб. Место — и после размера: macOS отсчитывает
    // его от нижнего края.
    window.set_outer_position(position);
    window.set_inner_size(size);
    window.set_outer_position(position);
}

/// Видно ли окно хоть на одном экране: пока оно лежало в трее, его экран могли отключить.
pub fn is_reachable(window: &Window) -> bool {
    let Ok(position) = window.outer_position() else {
        return true;
    };
    let own = Area {
        position,
        size: window.outer_size(),
    };
    let mut screens = window.available_monitors().peekable();
    screens.peek().is_none() || screens.any(|screen| own.meets(&Area::from(&screen)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area(x: i32, y: i32, width: u32, height: u32) -> Area {
        Area {
            position: PhysicalPosition::new(x, y),
            size: PhysicalSize::new(width, height),
        }
    }

    fn wanted() -> WindowSize {
        serde_json::from_str(
            r#"{"width":1280,"height":860,"minWidth":720,"minHeight":480,"background":[0,0,0]}"#,
        )
        .unwrap()
    }

    #[test]
    fn in_the_middle_of_its_screen() {
        let (size, position) = middle(&wanted(), area(0, 0, 1920, 1080), 1.0);
        assert_eq!(size, LogicalSize::new(1280.0, 860.0));
        assert_eq!(position, PhysicalPosition::new(320, 65));
        let (size, position) = middle(&wanted(), area(-3840, 100, 3840, 2160), 2.0);
        assert_eq!(size, LogicalSize::new(1280.0, 860.0));
        assert_eq!(position, PhysicalPosition::new(-3200, 230));
    }

    #[test]
    fn not_bigger_than_the_screen() {
        let (size, position) = middle(&wanted(), area(0, 0, 1366, 768), 1.0);
        assert_eq!(size, LogicalSize::new(1280.0, 678.0));
        assert_eq!(position, PhysicalPosition::new(43, 0));
        let (size, position) = middle(&wanted(), area(0, 0, 640, 480), 1.0);
        assert_eq!(size, LogicalSize::new(720.0, 480.0));
        assert_eq!(position, PhysicalPosition::new(0, 0));
    }

    #[test]
    fn a_window_of_a_gone_screen_is_not_reachable() {
        let screen = area(0, 0, 1920, 1080);
        assert!(area(1900, 1000, 800, 600).meets(&screen));
        assert!(!area(1920, 0, 800, 600).meets(&screen));
        assert!(!area(-900, -700, 800, 600).meets(&screen));
    }
}
