//! macOS: WKWebView.

use std::process::Command;

use block2::Block;
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSAlertStyle};
use objc2_foundation::NSString;
use objc2_web_kit::{
    WKFrameInfo, WKMediaCaptureType, WKNavigationAction, WKPermissionDecision, WKSecurityOrigin,
    WKUIDelegate, WKWebView, WKWebViewConfiguration, WKWindowFeatures,
};
use tao::event_loop::EventLoop;
use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS, WindowExtMacOS};
use tao::window::Window;
use tray_icon::menu::{ContextMenu, Menu};
use wry::{WebView, WebViewBuilder, WebViewBuilderExtDarwin, WebViewExtMacOS};

use crate::page::{Hooks, PageEvent};

/// Готовить здесь нечего.
pub fn prepare() {}

/// Без экрана macOS программу с окном и не запустит.
pub fn connect() -> Result<(), String> {
    Ok(())
}

/// Страницу WebKit на macOS держит в песочнице сам.
pub fn page_is_guarded() -> Result<(), String> {
    Ok(())
}

pub fn stay_behind<T>(event_loop: &mut EventLoop<T>) {
    event_loop.set_activation_policy(ActivationPolicy::Accessory);
    event_loop.set_activate_ignoring_other_apps(false);
}

pub fn prepare_child(_command: &mut Command) {}

/// WKWebView ссылается на помощника слабо — он живёт здесь.
pub struct PageKeeper {
    _delegate: Retained<PageDelegate>,
}

define_class!(
    /// Просьбы страницы к окну. Стоит вместо помощника wry, который не показывает `confirm()`
    /// (WKWebView без ответа считает его «нет»); остальное — те же отказы. Выбор файла не
    /// описан — WKWebView его не откроет: панели он не нужен.
    // SAFETY: NSObject не требует ничего от наследников; Drop у класса нет.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Hooks]
    struct PageDelegate;

    // SAFETY: у протокола нет условий к реализации.
    unsafe impl NSObjectProtocol for PageDelegate {}

    // SAFETY: подписи методов — из objc2-web-kit 0.3.2 (WKUIDelegate).
    unsafe impl WKUIDelegate for PageDelegate {
        #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn confirm_panel(
            &self,
            _webview: &WKWebView,
            message: &NSString,
            _frame: &WKFrameInfo,
            answer: &Block<dyn Fn(Bool)>,
        ) {
            answer.call((Bool::new((self.ivars().confirm)(&message.to_string())),));
        }

        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media_capture(
            &self,
            _webview: &WKWebView,
            _origin: &WKSecurityOrigin,
            _frame: &WKFrameInfo,
            _kind: WKMediaCaptureType,
            decide: &Block<dyn Fn(WKPermissionDecision)>,
        ) {
            decide.call((WKPermissionDecision::Deny,));
        }

        #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn new_window(
            &self,
            _webview: &WKWebView,
            _configuration: &WKWebViewConfiguration,
            action: &WKNavigationAction,
            _features: &WKWindowFeatures,
        ) -> Option<Retained<WKWebView>> {
            // SAFETY: action жив до конца вызова.
            let url = unsafe { action.request() }
                .URL()
                .and_then(|url| url.absoluteString());
            if let Some(url) = url {
                (self.ivars().event)(PageEvent::Refused {
                    url: url.to_string(),
                });
            }
            None
        }
    }
);

impl PageDelegate {
    fn new(mtm: MainThreadMarker, hooks: Hooks) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(hooks);
        // SAFETY: init у NSObject без условий.
        unsafe { msg_send![super(this), init] }
    }
}

pub fn tune<'a>(builder: WebViewBuilder<'a>, store: &str, hooks: &Hooks) -> WebViewBuilder<'a> {
    let event = hooks.event.clone();
    let builder = builder.with_on_web_content_process_terminate_handler(move || {
        event(PageEvent::Crashed {
            reason: "WebKit".into(),
        })
    });
    // Хранилище страницы здесь задаёт имя, а не папка (macOS 14 и новее; раньше — общее по умолчанию).
    match store_id(store) {
        Some(id) => builder.with_data_store_identifier(id),
        None => builder,
    }
}

fn store_id(text: &str) -> Option<[u8; 16]> {
    u128::from_str_radix(text, 16).ok().map(u128::to_be_bytes)
}

pub fn build(builder: WebViewBuilder, window: &Window) -> Result<WebView, String> {
    builder.build(window).map_err(|error| error.to_string())
}

pub fn adopt(webview: &WebView, hooks: Hooks) -> Result<PageKeeper, String> {
    let mtm = MainThreadMarker::new().ok_or("not the main thread")?;
    let delegate = PageDelegate::new(mtm, hooks);
    // SAFETY: помощник живёт в PageKeeper не меньше страницы.
    unsafe {
        webview
            .webview()
            .setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)))
    };
    Ok(PageKeeper {
        _delegate: delegate,
    })
}

/// WebKit сам отпускает память скрытой страницы.
pub fn set_memory_low(_webview: &WebView, _low: bool) {}

/// Память страницы — в процессах движка, и они уже уходят.
pub fn page_dropped() {}

/// WebKit снимает процесс и зависшей страницы вместе с WebView.
pub fn kill_page(_webview: &WebView) {}

pub fn show_context_menu(menu: &Menu, window: &Window) {
    // SAFETY: указатель — на вид живого окна.
    unsafe { menu.show_context_menu_for_nsview(window.ns_view(), None) };
}

pub fn set_app_menu(bar: &Menu) {
    bar.init_for_nsapp();
}

pub fn alert(text: &str) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let alert = NSAlert::new(mtm);
    alert.setAlertStyle(NSAlertStyle::Critical);
    alert.setMessageText(&NSString::from_str("Liver"));
    alert.setInformativeText(&NSString::from_str(text));
    alert.runModal();
}

pub fn confirm(title: &str, detail: &str, buttons: [&str; 2]) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(detail));
    for button in buttons {
        alert.addButtonWithTitle(&NSString::from_str(button));
    }
    alert.runModal() == NSAlertFirstButtonReturn
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_name() {
        assert_eq!(
            store_id("000102030405060708090a0b0c0d0e0f"),
            Some([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
        );
        assert_eq!(store_id("not hex"), None);
    }
}
