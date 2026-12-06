// The element picker. The background service worker injects it into the current tab when the
// User clicks "Pick an element". A transparent cover catches the mouse, so the page never gets
// the pointer events or the click; the element underneath is found with elementsFromPoint. The
// cover, outline and bar live in a shadow root, so the page's styles cannot change them. It tells
// the background { type: 'picked', selector, alternatives, text } or { type: 'cancelPicking' }.
// Page text is only ever set as text (textContent), and never logged.
(() => {
  // Already picking in this page: carry on.
  if (globalThis.peekabooPicking) return;
  globalThis.peekabooPicking = true;

  const MAX_TEXT = 2000; // As the server refuses longer values.
  const SHOWN_TEXT = 80;
  const PROMPT = 'Click the part you want to watch · Esc to cancel';
  const NO_TEXT = 'This part has no text to watch. Pick another.';
  const CANT_READ = "This part can't be read. Pick another.";
  const TOO_MUCH = 'This part has too much text to watch. Pick another.';
  // Stopped inside the picker, so the page never sees them.
  const POINTER_EVENTS = [
    'click', 'dblclick', 'auxclick', 'contextmenu', 'mousedown', 'mouseup', 'mousemove',
    'mouseover', 'mouseout', 'pointerdown', 'pointerup', 'pointermove', 'pointerover',
    'pointerout', 'pointercancel', 'touchstart', 'touchmove', 'touchend', 'touchcancel',
  ];
  const STYLE = `
    :host { all: initial; }
    .cover { position: fixed; inset: 0; cursor: crosshair; background: transparent; }
    .outline {
      position: fixed; box-sizing: border-box; pointer-events: none; display: none;
      border: 2px solid #1a73e8; background: rgba(26, 115, 232, 0.15);
    }
    .bar {
      position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
      display: flex; gap: 8px; align-items: center; max-width: calc(100vw - 48px);
      padding: 8px 12px; border-radius: 8px; background: #202124; color: #fff;
      font: 14px/1.4 system-ui, sans-serif; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
    }
    .message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    button { font: inherit; cursor: pointer; }
  `;

  const selectorModule = import(chrome.runtime.getURL('selector.js'));
  // The page may be going away, or the extension reloaded: then there is no one to tell.
  const tell = (message) => chrome.runtime.sendMessage(message).catch(() => {});

  const make = (tag, part, className = part) => {
    const element = document.createElement(tag);
    if (part) element.dataset.part = part;
    if (className) element.className = className;
    return element;
  };

  const host = document.createElement('div');
  host.id = 'peekaboo-picker';
  host.style.cssText = 'all: initial !important; position: fixed !important; top: 0 !important;'
    + ' left: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important;';
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = STYLE;
  const cover = make('div', 'cover');
  const outline = make('div', 'outline');
  const bar = make('div', 'bar');
  const message = make('span', 'message');
  const buttons = make('span', null, 'buttons');
  bar.append(message, buttons);
  root.append(style, cover, outline, bar);

  // 'picking', or 'picked' once an element is picked.
  let state = 'picking';
  // The element outlined.
  let target = null;

  function button(text, onClick) {
    const made = document.createElement('button');
    made.type = 'button';
    made.textContent = text;
    made.addEventListener('click', onClick);
    return made;
  }

  function showPicking(text = PROMPT) {
    state = 'picking';
    message.textContent = text;
    buttons.replaceChildren(button('Cancel', end));
  }

  function showPicked(text) {
    state = 'picked';
    const shown = text.length > SHOWN_TEXT ? `${text.slice(0, SHOWN_TEXT)}…` : text;
    message.textContent = `Picked: “${shown}”`;
    buttons.replaceChildren(button('Pick again', pickAgain), button('Cancel', end));
  }

  function draw() {
    if (!target?.isConnected) {
      outline.style.display = 'none';
      return;
    }
    const box = target.getBoundingClientRect();
    Object.assign(outline.style, {
      display: 'block',
      left: `${box.left}px`,
      top: `${box.top}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
    });
  }

  // The page's element under the point, inside open shadow roots too.
  function elementAt(x, y) {
    let found = document.elementsFromPoint(x, y).find((element) => element !== host);
    while (found?.shadowRoot) {
      const shadow = found.shadowRoot;
      const inner = shadow.elementsFromPoint(x, y).find((element) => element.getRootNode() === shadow);
      if (!inner) break;
      found = inner;
    }
    return found ?? null;
  }

  // The element's visible text, as the server reads it: whitespace collapsed and trimmed.
  const textOf = (element) => (element.innerText ?? '').replace(/\s+/g, ' ').trim();

  async function pick(element) {
    const text = element && element.localName !== 'iframe' && element.localName !== 'frame' ? textOf(element) : '';
    if (!text) return showPicking(NO_TEXT);
    const selectors = (await selectorModule).buildSelectors(element);
    if (!selectors) return showPicking(CANT_READ);
    if (text.length > MAX_TEXT) return showPicking(TOO_MUCH);
    target = element;
    draw();
    showPicked(text);
    await tell({ type: 'picked', ...selectors, text });
  }

  function pickAgain() {
    tell({ type: 'cancelPicking' });
    target = null;
    draw();
    showPicking();
  }

  function onKey(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    end();
  }

  // Removes the picker, and the stored result.
  function end() {
    host.remove();
    window.removeEventListener('scroll', draw, true);
    window.removeEventListener('resize', draw);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pagehide', end);
    window.removeEventListener('hashchange', end);
    window.removeEventListener('popstate', end);
    delete globalThis.peekabooPicking;
    tell({ type: 'cancelPicking' });
  }

  for (const type of POINTER_EVENTS) root.addEventListener(type, (event) => event.stopPropagation());
  // No text selection or focus change in the page.
  cover.addEventListener('mousedown', (event) => event.preventDefault());
  cover.addEventListener('mousemove', (event) => {
    if (state !== 'picking') return;
    target = elementAt(event.clientX, event.clientY);
    draw();
  });
  cover.addEventListener('click', (event) => {
    if (state === 'picking') pick(elementAt(event.clientX, event.clientY));
  });
  window.addEventListener('scroll', draw, { capture: true, passive: true });
  window.addEventListener('resize', draw);
  window.addEventListener('keydown', onKey, true);
  // Leaving the page, or moving within it, ends picking.
  window.addEventListener('pagehide', end);
  window.addEventListener('hashchange', end);
  window.addEventListener('popstate', end);

  showPicking();
  document.documentElement.append(host);
})();
