// The popup only shows the state: the background service worker does the work. Page text is
// always set as text (textContent), never as HTML.
const MESSAGES = {
  ended: 'Your sign-in has ended, please sign in again',
  unreachable: "Can't reach Peekaboo, try again",
  cantPick: "Peekaboo can't pick on this page",
};
// The reason sentences of the Broken email (server/src/alerts/broken-email.ts): keep them the same.
const REASONS = {
  page_gone: 'the page no longer exists',
  blocked: 'the site refused our request',
  unreachable: 'the page could not be reached',
  element_not_found: 'the element you picked was not found; the item may be sold out, or the page redesigned',
  value_too_long: 'the text of the element is now too long to watch',
  address_not_allowed: 'the page, or where it redirects to, is at an address that is not allowed',
  page_too_large: 'the page is larger than 5 MB',
};
const STATUS = { active: 'Watching', pending: 'Waiting for confirmation', broken: 'Stopped' };
const ADVICE = 'Create a new Watch to keep watching.';

const signedIn = document.getElementById('signed-in');
const message = document.getElementById('message');
const button = document.getElementById('sign-in');
const pick = document.getElementById('pick');
const list = document.getElementById('watches');
// Only in the page while it is shown.
const noWatches = document.createElement('p');
noWatches.textContent = 'No Watches yet.';

let email = null;
// Whether the list was loaded: then an empty one says "No Watches yet."
let loaded = false;

function show(state) {
  email = state.email;
  signedIn.textContent = email ? `Signed in as ${email}` : '';
  signedIn.hidden = !email;
  message.textContent = MESSAGES[state.problem] ?? '';
  message.hidden = !state.problem;
  button.hidden = Boolean(email);
  pick.hidden = !email;
  if (!email) showWatches(null);
}

// null clears the list and hides "No Watches yet."
function showWatches(watches) {
  list.replaceChildren(...(watches ?? []).map(row));
  loaded = Boolean(watches);
  showCount();
}

function showCount() {
  list.hidden = !list.children.length;
  if (loaded && !list.children.length) list.before(noWatches);
  else noWatches.remove();
}

// A problem from the background: an ended sign-in signs out, an unreachable API keeps the state.
const showProblem = (problem) => show({ email: problem === 'ended' ? null : email, problem });

function element(tag, text, className) {
  const made = document.createElement(tag);
  if (text !== undefined) made.textContent = text;
  if (className) made.className = className;
  return made;
}

// One line, cut off with "…"; the full text shows on hover.
function line(text, full = text) {
  const made = element('p', text, 'line');
  made.title = full;
  return made;
}

const when = (at) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function reasonText({ status, failureReason }) {
  const reason = REASONS[failureReason];
  if (status === 'broken') return `${reason ? `Stopped: ${reason}.` : 'Stopped.'} ${ADVICE}`;
  if (reason) return `${reason[0].toUpperCase()}${reason.slice(1)}.`;
  return null;
}

function pageLink(address) {
  const url = URL.parse(address);
  const link = element('a', `${url?.hostname || address} ↗`, 'page');
  link.title = address;
  // Only web addresses are links.
  if (url?.protocol === 'http:' || url?.protocol === 'https:') {
    link.href = address;
    link.target = '_blank';
    link.rel = 'noopener';
  }
  return link;
}

function row(watch) {
  const item = element('li');
  const actions = element('span', undefined, 'actions');
  const head = element('div', undefined, 'head');
  head.append(pageLink(watch.pageAddress), element('span', STATUS[watch.status] ?? watch.status, 'status'), actions);
  item.append(head);
  item.append(watch.observedValue === null
    ? line('No value yet')
    : line(`Value: ${watch.observedValue}`, watch.observedValue));
  if (watch.lastChange) {
    const { oldValue, newValue, at } = watch.lastChange;
    item.append(line(`Last change: ${oldValue} → ${newValue} · ${when(at)}`));
  } else {
    item.append(line('No changes yet'));
  }
  const reason = reasonText(watch);
  if (reason) item.append(element('p', reason, 'reason'));
  deleteButtons(watch.id, item, actions);
  return item;
}

function actionButton(text, onClick) {
  const made = element('button', text);
  made.type = 'button';
  made.addEventListener('click', onClick);
  return made;
}

// "Delete" → "Delete? Yes / No".
function deleteButtons(id, item, actions) {
  const ask = () => actions.replaceChildren(actionButton('Delete', confirm));
  const confirm = () =>
    actions.replaceChildren(element('span', 'Delete?'), actionButton('Yes', remove), actionButton('No', ask));
  const remove = async () => {
    for (const each of actions.querySelectorAll('button')) each.disabled = true;
    const answer = await chrome.runtime.sendMessage({ type: 'deleteWatch', id });
    if (answer.ok) {
      item.remove();
      showCount();
      return;
    }
    ask();
    showProblem(answer.problem);
  };
  ask();
}

async function loadWatches() {
  const answer = await chrome.runtime.sendMessage({ type: 'listWatches' });
  if (answer.problem) showProblem(answer.problem);
  else showWatches(answer.watches);
}

async function start(state) {
  show(state);
  if (state.email && !state.problem) await loadWatches();
}

button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    await start(await chrome.runtime.sendMessage({ type: 'signIn' }));
  } finally {
    button.disabled = false;
  }
});

// Picking happens in the page: the popup closes once it has started.
pick.addEventListener('click', async () => {
  pick.disabled = true;
  const answer = await chrome.runtime.sendMessage({ type: 'startPicking' });
  if (answer.ok) {
    window.close();
    return;
  }
  pick.disabled = false;
  showProblem(answer.problem);
});

await start(await chrome.runtime.sendMessage({ type: 'status' }));
