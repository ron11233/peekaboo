// The element picker. The background service worker injects it into the current tab when the
// User clicks "Pick an element". A transparent cover catches the mouse, so the page never gets
// the pointer events or the click; the element underneath is found with elementsFromPoint. The
// cover, outline and bar live in a shadow root, so the page's styles cannot change them. It tells
// the background { type: 'picked', selector, alternatives, text, address } or { type: 'cancelPicking' }.
// After a pick, Watch this creates a Watch, and the bar asks the background for its value until it
// has one, then offers Confirm or Discard (createWatch, pollWatch, confirmWatch, discardWatch; see
// background.js). Page text and values are only ever set as text (textContent), and never logged.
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
  const CHECKING = 'Checking the page…';
  const DIFFERENT = 'This is not what you picked: check before confirming.';
  const GONE = 'This Watch no longer exists. Try again.';
  const TOO_LONG = 'This took too long. Try again.';
  // The refusals of Create Watch, by their reason.
  const REFUSALS = {
    address_not_allowed: "Peekaboo can't watch pages at this address.",
    watch_limit_reached: 'You have 20 Watches waiting or active. Delete one to add another.',
    creation_rate_limited: "You've created 10 Watches in the last hour. Try again later.",
    first_check_not_queued: "Peekaboo couldn't start checking this page. Try again.",
    invalid_input: "Peekaboo can't watch this part. Pick another.",
  };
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
    .warning { color: #fdd663; }
    button { font: inherit; cursor: pointer; }
  `;

  const selectorModule = import(chrome.runtime.getURL('selector.js'));
  const messagesModule = import(chrome.runtime.getURL('messages.js'));
  // The page may be going away, or the extension reloaded: then there is no one to tell, and the
  // answer is undefined.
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
  const warning = make('span', 'warning');
  const buttons = make('span', null, 'buttons');
  bar.append(message, warning, buttons);
  root.append(style, cover, outline, bar);

  // 'picking' until an element is picked; then clicks on the page pick nothing.
  let state = 'picking';
  // The element outlined, and its text once picked.
  let target = null;
  let pickedText = '';
  // Counts the waits for a value: a wait whose number is no longer current stops.
  let waits = 0;
  let pollTimer = null;

  function stopWaiting() {
    waits += 1;
    clearTimeout(pollTimer);
  }

  function button(text, onClick) {
    const made = document.createElement('button');
    made.type = 'button';
    made.textContent = text;
    made.addEventListener('click', onClick);
    return made;
  }

  const cut = (text) => (text.length > SHOWN_TEXT ? `${text.slice(0, SHOWN_TEXT)}…` : text);
  const collapsed = (text) => text.replace(/\s+/g, ' ').trim();

  function show(text, choices, note = '') {
    message.textContent = text;
    warning.textContent = note;
    warning.hidden = !note;
    buttons.replaceChildren(...choices);
  }

  // Buttons stay disabled while their call runs.
  function disableButtons() {
    for (const each of buttons.querySelectorAll('button')) each.disabled = true;
  }

  function showPicking(text = PROMPT) {
    stopWaiting();
    state = 'picking';
    show(text, [button('Cancel', end)]);
  }

  function showPicked(text) {
    state = 'picked';
    pickedText = text;
    show(`Picked: “${cut(text)}”`, [button('Watch this', watch), button('Pick again', pickAgain), button('Cancel', end)]);
  }

  const showRetry = (text) => show(text, [button('Try again', watch), button('Cancel', end)]);

  async function showProblem(problem) {
    const { PROBLEMS } = await messagesModule;
    // Signing in again happens in the popup.
    if (problem === 'ended') show(PROBLEMS.ended, [button('Cancel', end)]);
    else showRetry(REFUSALS[problem] ?? PROBLEMS.unreachable);
  }

  // Watch this, and Try again: creates a Watch from the stored pick, then waits for its value.
  async function watch() {
    stopWaiting();
    const wait = waits;
    state = 'watching';
    disableButtons();
    const created = await tell({ type: 'createWatch' });
    if (wait !== waits) return;
    if (!created?.ok) return showProblem(created?.problem);
    show(CHECKING, [button('Cancel', end)]);
    const started = Date.now();
    const poll = async () => {
      const answer = await tell({ type: 'pollWatch' });
      if (wait !== waits) return;
      if (answer?.value !== undefined) return showValue(answer.value);
      if (answer?.failureReason) {
        const { reasonSentence, PROBLEMS } = await messagesModule;
        return showRetry(reasonSentence(answer.failureReason) ?? PROBLEMS.unreachable);
      }
      if (answer?.gone) return showRetry(GONE);
      if (answer?.problem === 'ended') return showProblem('ended');
      // Waiting, or the API out of reach for now.
      if (Date.now() - started >= created.timeLimitMs) {
        await tell({ type: 'discardWatch' });
        if (wait !== waits) return;
        return answer?.waiting ? showRetry(TOO_LONG) : showProblem('unreachable');
      }
      pollTimer = setTimeout(poll, created.pollIntervalMs);
    };
    pollTimer = setTimeout(poll, created.pollIntervalMs);
  }

  function showValue(value) {
    const note = collapsed(value) === collapsed(pickedText) ? '' : DIFFERENT;
    show(`The service sees: “${cut(value)}”`, [
      button('Confirm', () => confirm(value)),
      button('Discard', discard),
    ], note);
  }

  async function confirm(value) {
    disableButtons();
    const answer = await tell({ type: 'confirmWatch' });
    if (answer?.ok) show(`Watching “${cut(value)}”. You'll get an email when it changes.`, [button('Done', end)]);
    else if (answer?.gone) showRetry(GONE);
    else showProblem(answer?.problem);
  }

  async function discard() {
    disableButtons();
    await tell({ type: 'discardWatch' });
    pickAgain();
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
    await tell({ type: 'picked', ...selectors, text, address: location.href });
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

  // Removes the picker, and the stored result. The background also deletes a Pending Watch.
  function end() {
    stopWaiting();
    host.remove();
    window.removeEventListener('scroll', draw, true);
    window.removeEventListener('resize', draw);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pagehide', end);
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
  // Only leaving or reloading the page ends picking: the page changing its own address (pushState,
  // #…, Back within the page) keeps it.
  window.addEventListener('pagehide', end);

  showPicking();
  document.documentElement.append(host);
})();
