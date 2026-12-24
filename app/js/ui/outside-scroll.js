/*
Lets the mouse wheel or trackpad scroll the current page from anywhere in the window.

On a wide screen the app is a narrow column, and each page view is its own scroll container (see page-transitions.css), so a wheel over the empty sides, the header or the navigation would do nothing. This passes that wheel movement on to the active page. Popups and menus are left alone: they sit outside the shell and scroll themselves.
@category ui
*/

const LINE_HEIGHT = 16;

/** @param {HTMLElement} container the page stack holding the active page view */
export const initOutsideScroll = (container) => {
  window.addEventListener("wheel", (event) => {
    // ctrl + wheel is zoom (also a trackpad pinch); shift + wheel is sideways.
    if (event.defaultPrevented || event.ctrlKey || event.shiftKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const isBackground = target.matches("html, body, .app") || target.closest(".app > header, body > nav");
    if (!isBackground) return;

    const page = container.querySelector(":scope > .page-view.is-active");
    if (!page) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_HEIGHT
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? page.clientHeight : 1;
    page.scrollTop += event.deltaY * unit;
  }, { passive: true });
};
