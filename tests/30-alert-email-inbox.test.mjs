// The content of an Alert email, the fake inbox and the settings of the Alert sender (ticket #15).
//
// R4  the email shows the old value, new value and page link, and goes to the User's email as it is
//     at the time of sending
// R5  the subject is "Peekaboo: a change on <host name>", with no page text
// R6  an HTML and a plain-text copy; page text and the page address are escaped in the HTML
// R7  values are shown in full; the link is clickable only for http and https addresses
// R18 the sender refuses to start without a valid destination, and with the fake inbox in production
// R19 compose.yaml has the sender (same image as the API, no port) and the fake inbox on
//     127.0.0.1:8025 only
// R20 the fake inbox lists and clears messages, can fail or hang, keeps them in memory only and shows
//     their HTML in a sandboxed frame
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { after, test } from 'node:test';
import { load } from 'cheerio';
import {
  DESTINATION, INBOX, INBOX_SERVICE, INTERVAL, SENDER, alertsOf, assertUnsent, clearInbox, closePurgeClient,
  createSender, inbox, insertAlert, insertAlertFor, messageWith, messages, quietStack, reset, setInbox,
  startSender, stopSender, waitForInbox, waitForSent,
} from './alert-helpers.mjs';
import { account } from './auth-helpers.mjs';
import { closeQueueClient, withShop } from './first-check-helpers.mjs';
import { cleanup, composeConfig, composeOk, inspect, logs, sleep, sql, waitFor } from './helpers.mjs';
import { closeSchedulerQueueClient } from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

// Sends one Alert through a running sender and returns its email.
async function emailFor(options) {
  const alert = await insertAlert(options);
  return { ...alert, message: await messageWith(alert.newValue, 15_000) };
}

// A running sender with a short backup interval, shared by the content tests.
async function sending() {
  await reset();
  await startSender({ [INTERVAL]: 1 });
}

// The text a reader of the HTML copy sees.
function visibleText(document) {
  const page = load(document);
  page('head, script, style').remove();
  return page.root().text();
}
const tagsOf = (document) => load(document)('*').toArray().map((element) => element.name);
const attributesOf = (document) =>
  load(document)('*').toArray().flatMap((element) => Object.keys(element.attribs));
const linksOf = (document) => load(document)('[href]').toArray().map((element) => element.attribs.href);

// A link may be written as stored or in its normalised form.
function assertLinksTo(message, address) {
  const forms = [address, new URL(address).href];
  const links = linksOf(message.html);
  assert.ok(links.length >= 1, `the HTML has no clickable link: ${message.html.slice(0, 800)}`);
  for (const link of links) assert.ok(forms.includes(link), `a link goes elsewhere: ${link}`);
  assert.ok(forms.some((form) => message.text.includes(form)), 'the plain-text copy has no page link');
}

test('[R4][R5][R6][R7] an email has an HTML and a text copy with both values and a link, and a subject naming only the host', async () => {
  await sending();
  const address = 'https://shop.example.com:8443/item/42?colour=red&size=9';
  const { message, newValue } = await emailFor({ address, oldValue: 'Sold out' });
  assert.equal(message.subject, 'Peekaboo: a change on shop.example.com');
  assert.ok(tagsOf(message.html).length > 3, 'the HTML copy has no markup');
  for (const copy of [visibleText(message.html), message.text]) {
    assert.ok(copy.includes('Sold out'), `the old value is missing: ${copy.slice(0, 500)}`);
    assert.ok(copy.includes(newValue), `the new value is missing: ${copy.slice(0, 500)}`);
  }
  assertLinksTo(message, address);
});

test('[R6][R5] page values containing HTML appear as text, add no element and stay out of the subject', async () => {
  await sending();
  const plain = await emailFor({ oldValue: 'plain old', newValue: 'plain new' });
  const oldValue = '<script>alert("zz-old")</script> <a href="http://evil.example/">zz-click</a> &amp; <!-- zz';
  const newValue = `"><img src=x onerror=alert(1)> </p></div></body> <b>zz-bold</b> 'q' & 5 < 6`;
  const { message } = await emailFor({ oldValue, newValue });

  const text = visibleText(message.html);
  assert.ok(text.includes(oldValue), `the old value is not shown as written: ${message.html.slice(0, 1500)}`);
  assert.ok(text.includes(newValue), `the new value is not shown as written: ${message.html.slice(0, 1500)}`);
  assert.deepEqual(tagsOf(message.html), tagsOf(plain.message.html), 'page text changed the markup');
  assert.deepEqual(attributesOf(message.html), attributesOf(plain.message.html), 'page text added attributes');
  assert.deepEqual(linksOf(message.html), linksOf(plain.message.html), 'page text added a link');
  // The plain-text copy is not markup: the values are there as they are.
  assert.ok(message.text.includes(oldValue) && message.text.includes(newValue), 'the text copy changed a value');
  assert.equal(message.subject, 'Peekaboo: a change on fake-shop');
});

test('[R6][R7] a page address containing HTML is escaped, in the link and in the text', async () => {
  await sending();
  const plain = await emailFor({ address: 'http://fake-shop:8080/plain', oldValue: 'a', newValue: 'plain address' });
  const address = `http://fake-shop:8080/p?q="><script>alert(1)</script>&x=<b>'</b>`;
  const { message } = await emailFor({ address, oldValue: 'a', newValue: 'odd address' });
  assert.deepEqual(tagsOf(message.html), tagsOf(plain.message.html), 'the page address changed the markup');
  assert.deepEqual(attributesOf(message.html), attributesOf(plain.message.html), 'the page address added attributes');
  assertLinksTo(message, address);
  const text = visibleText(message.html);
  assert.ok([address, new URL(address).href].some((form) => text.includes(form)),
    `the page address is not shown as text: ${message.html.slice(0, 1500)}`);
  assert.equal(message.subject, 'Peekaboo: a change on fake-shop');
});

test('[R7] only http and https addresses are clickable; other addresses are shown as text', async () => {
  await sending();
  for (const address of ['javascript:alert(document.cookie)', 'ftp://files.example.com/price.txt',
    'data:text/html,<b>x</b>']) {
    const { message } = await emailFor({ address });
    assert.deepEqual(linksOf(message.html), [], `${address} is clickable`);
    assert.ok(visibleText(message.html).includes(address), `${address} is not shown in the HTML copy`);
    assert.ok(message.text.includes(address), `${address} is not shown in the text copy`);
  }
  for (const address of ['HTTP://Shop.Example.com/a', 'https://shop.example.com/b']) {
    assertLinksTo((await emailFor({ address })).message, address);
  }
});

test('[R7] values of 2,000 characters are shown in full', async () => {
  await sending();
  const long = (word) => `${`${word} `.repeat(400).slice(0, 1990)} end-${word}`;
  const oldValue = long('olds');
  const newValue = long('news');
  const { message } = await emailFor({ oldValue, newValue });
  for (const copy of [visibleText(message.html), message.text]) {
    assert.ok(copy.includes(oldValue), 'the old value is cut or changed');
    assert.ok(copy.includes(newValue), 'the new value is cut or changed');
  }
});

test('[R4] the recipient is the User\'s email at the time of sending, and no other User\'s', async () => {
  await reset();
  const first = await insertAlertFor();
  const second = await insertAlertFor();
  const moved = account().email;
  await sql(`update users set email = '${moved}' where id = '${first.session.userId}'`);
  await createSender({ [INTERVAL]: 1 });
  await waitForSent(first.watchId, 60_000);
  await waitForSent(second.watchId);
  const received = await messages();
  assert.equal(received.length, 2);
  assert.equal(received.find((message) => message.text.includes(first.newValue)).to, moved);
  assert.equal(received.find((message) => message.text.includes(second.newValue)).to, second.email);
});

// The sender's settings ----------------------------------------------------------------------------

async function assertRefused(settings, names, { thenSend = false } = {}) {
  await reset();
  const alert = await insertAlert();
  try {
    await createSender({ [INTERVAL]: 1, ...settings });
    await waitFor('the Alert sender to exit with an error', async () => {
      const { State } = await inspect(SENDER);
      assert.equal(await messages().then((all) => all.length), 0, 'the sender started and sent');
      return State.Status === 'exited' && State.ExitCode !== 0;
    }, 60_000);
    const output = await logs(SENDER);
    assert.match(output, names, `the reason is not given:\n${output.slice(-1500)}`);
    await assertUnsent(alert.watchId);
  } finally {
    await stopSender();
  }
  // The same Alert is sent by a sender with good settings. Checked once, to save time.
  if (!thenSend) return;
  await createSender({ [INTERVAL]: 1 });
  await waitForSent(alert.watchId, 60_000);
  assert.equal((await alertsOf(alert.watchId)).length, 1);
}

for (const [name, value] of [['missing', null], ['empty', ''], ['not an address', 'soon'],
  ['not http or https', 'ftp://fake-inbox:8025']]) {
  test(`[R18] the sender refuses to start when ${DESTINATION} is ${name}`, async () => {
    await assertRefused({ [DESTINATION]: value }, new RegExp(DESTINATION));
  });
}

test('[R18] the sender refuses the fake inbox when NODE_ENV is production', async () => {
  await assertRefused({ NODE_ENV: 'production' }, new RegExp(`${DESTINATION}|production`), { thenSend: true });
});

// Compose and the fake inbox -----------------------------------------------------------------------

test('[R19] compose.yaml has the sender, from the same build as the API and with no port, and the fake inbox', async () => {
  const { services } = await composeConfig();
  assert.ok(services[SENDER], `service "${SENDER}" is missing`);
  assert.ok(services[INBOX_SERVICE], `service "${INBOX_SERVICE}" is missing`);
  assert.equal(services[SENDER].build?.context, services.api.build.context);
  assert.deepEqual(services[SENDER].ports ?? [], []);
});

const canConnect = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 2000 });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.on('connect', () => done(true));
    socket.on('error', () => done(false));
    socket.on('timeout', () => done(false));
  });

test('[R19] the fake inbox answers on localhost port 8025 and not on the network address', async () => {
  await quietStack();
  const { port } = new URL(INBOX);
  assert.ok(await canConnect('127.0.0.1', Number(port)), 'port 8025 is closed on localhost');
  const external = Object.values(networkInterfaces())
    .flat()
    .filter((address) => address.family === 'IPv4' && !address.internal);
  for (const { address } of external) {
    assert.ok(!(await canConnect(address, Number(port))), `port ${port} is open on ${address}`);
  }
});

const message = (n, html = `<p>body ${n}</p>`) => ({
  to: `user${n}@example.com`, subject: `subject ${n}`, html, text: `text ${n}`,
});
const post = (body) => inbox('/messages', { method: 'POST', body });
// The status of a post, or 'no answer' after 3 seconds.
async function tryPost(body) {
  try {
    const response = await fetch(`${INBOX}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    return response.status;
  } catch (error) {
    assert.equal(error.name, 'TimeoutError', String(error));
    return 'no answer';
  }
}

// Only the four parts: the inbox may add its own.
const listed = async () => (await messages()).map(({ to, subject, html, text }) => ({ to, subject, html, text }));

test('[R20] the fake inbox lists messages oldest first and clears them', async () => {
  await reset();
  await post(message(1));
  await post(message(2));
  assert.deepEqual(await listed(), [message(1), message(2)]);
  await clearInbox();
  assert.deepEqual(await listed(), []);
});

test('[R20] the fake inbox can fail or hang, for all messages or for one address, and recovers', async () => {
  await reset();
  await setInbox('fail');
  assert.ok((await tryPost(message(1))) >= 400, 'the message was accepted');
  await setInbox('hang');
  assert.equal(await tryPost(message(1)), 'no answer');
  assert.deepEqual(await messages(), []);

  await setInbox('fail', message(1).to);
  assert.ok((await tryPost(message(1))) >= 400);
  await post(message(2));
  await setInbox('hang', message(1).to);
  assert.equal(await tryPost(message(1)), 'no answer');
  await post(message(3));

  await setInbox('ok');
  await post(message(1));
  assert.deepEqual(await listed(), [message(2), message(3), message(1)]);
});

test('[R20] the fake inbox forgets its messages when it restarts', async () => {
  await reset();
  await post(message(1));
  assert.equal((await messages()).length, 1);
  await composeOk(['restart', INBOX_SERVICE], { files: withShop() });
  await waitForInbox();
  await sleep(1000);
  assert.deepEqual(await messages(), []);
});

test('[R20] the inbox page shows each email\'s HTML in a sandboxed frame, so that no script of a message runs', async () => {
  await reset();
  const hostile = '<p>zz-body</p><script>window.zzRan = true</script>';
  const sent = [
    message(1, hostile),
    {
      to: '<i id="zz-to">@example.com',
      subject: '<script id="zz-subject">alert(1)</script>',
      html: '"></iframe><script id="zz-escape">alert(1)</script><p>zz-second</p>',
      text: '</pre><script id="zz-text">alert(1)</script>',
    },
  ];
  for (const body of sent) await post(body);

  const page = load(await inbox('/'));
  for (const id of ['zz-to', 'zz-subject', 'zz-escape', 'zz-text']) {
    assert.equal(page(`#${id}`).length, 0, `${id} became part of the page itself`);
  }
  assert.ok(!page('script').text().includes('zzRan'), 'the script of a message is part of the page itself');

  const frames = page('iframe').toArray();
  assert.equal(frames.length, sent.length, 'not one frame for each email');
  const shown = [];
  for (const frame of frames) {
    const { sandbox, srcdoc, src } = frame.attribs;
    assert.notEqual(sandbox, undefined, 'a frame is not sandboxed');
    assert.ok(!sandbox.split(/\s+/).includes('allow-scripts'), `scripts may run: sandbox="${sandbox}"`);
    shown.push(srcdoc ?? (await inbox(new URL(src, `${INBOX}/`).href.slice(INBOX.length))));
  }
  for (const { html } of sent) {
    assert.ok(shown.some((content) => content.includes(html)), `no frame shows: ${html}`);
  }
});
