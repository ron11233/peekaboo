// Shared helpers for the tests of sending through Amazon SES (ticket #30), against LocalStack.
//
// What the tests expect:
//   - LocalStack runs SES and, once ready, has verified the From identity FROM_IDENTITY in us-east-1
//   - LocalStack lists the emails it accepted at GET /_aws/ses, and forgets them on DELETE
//   - the Alert sender sends through SES with the settings of SES_SETTINGS
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SENDER, clearInbox, countOf, createSender, insertAlert } from './alert-helpers.mjs';
import { withShop } from './first-check-helpers.mjs';
import { composeOk, inspect, logs, sleep, sql, waitFor } from './helpers.mjs';
import { idOf } from './scheduler-helpers.mjs';

const LOCALSTACK = 'http://127.0.0.1:4566';
export const FROM_IDENTITY = 'alerts@peekaboo.test';
export const FROM = `Peekaboo <${FROM_IDENTITY}>`;
export const REGION = 'us-east-1';

// Settings from the developer's shell must not change what the tests see.
for (const name of ['EMAIL_SENDER', 'SES_FROM_ADDRESS', 'SES_ENDPOINT']) delete process.env[name];

// The Alert sender sending through LocalStack's SES, with LocalStack's dummy credentials and without
// the fake inbox.
export const SES_SETTINGS = {
  EMAIL_SENDER: 'ses',
  SES_FROM_ADDRESS: FROM,
  AWS_REGION: REGION,
  SES_ENDPOINT: 'http://localstack:4566',
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'test',
  FAKE_INBOX_URL: null,
};

// LocalStack's SES ----------------------------------------------------------------------------------

async function ses(method) {
  const response = await fetch(`${LOCALSTACK}/_aws/ses`, { method, signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  assert.ok(response.ok, `LocalStack answered ${response.status} to ${method} /_aws/ses: ${text.slice(0, 300)}`);
  return text;
}

// The emails SES accepted, oldest first, as { to, from, subject, html, text }.
export const sesMessages = async () =>
  JSON.parse(await ses('GET')).messages.map((message) => ({
    to: message.Destination?.ToAddresses ?? [],
    from: message.Source,
    subject: message.Subject,
    html: message.Body?.html_part ?? '',
    text: message.Body?.text_part ?? '',
  }));

export const clearSes = () => ses('DELETE');

export const sesCountOf = async (value) => (await sesMessages()).filter((message) => message.text.includes(value)).length;

export const sesMessageWith = (value, timeout = 30_000) =>
  waitFor(`an SES email with ${value.slice(0, 80)}`, async () =>
    (await sesMessages()).find((message) => message.text.includes(value)), timeout);

// The sender -------------------------------------------------------------------------------------

// A sender through SES that has proved to be up, by sending an Alert that was waiting when it started.
export async function startSesSender(settings = {}) {
  const probe = await insertAlert({ newValue: `probe-${randomUUID()}` });
  await createSender({ ...SES_SETTINGS, ...settings });
  await waitFor('the sender to send the waiting Alert through SES', async () => {
    const { State } = await inspect(SENDER);
    assert.notEqual(State.Status, 'exited', `the Alert sender stopped:\n${(await logs(SENDER)).slice(-2000)}`);
    return (await sesCountOf(probe.newValue)) > 0;
  }, 60_000);
  assert.equal(await countOf(probe.newValue), 0, 'the probe also reached the fake inbox');
  await sleep(1000);
  await sql(`delete from watches where ${idOf(probe.watchId)}`);
  await clearSes();
  await clearInbox();
}

// Endpoints that misbehave ------------------------------------------------------------------------

// Run inside the fake shop's container: on HANG_PORT a server that takes requests and never answers,
// on FAIL_PORT one that answers each with 503, as SES does when it is unavailable. Each counts the
// requests it gets in a file.
export const HANG_PORT = 9999;
export const FAIL_PORT = 9998;
const SERVERS = `
const http = require('node:http');
const fs = require('node:fs');
for (const [port, fail] of [[${HANG_PORT}, false], [${FAIL_PORT}, true]]) {
  http.createServer((request, response) => {
    request.resume();
    fs.appendFileSync('/tmp/hits-' + port, 'x');
    if (!fail) return;
    response.writeHead(503, { 'content-type': 'text/xml' });
    response.end('<ErrorResponse><Error><Type>Receiver</Type><Code>ServiceUnavailable</Code><Message>zz unavailable</Message></Error></ErrorResponse>');
  }).listen(port, '0.0.0.0');
}`;

let started;
export const startBadEndpoints = () =>
  (started ??= (async () => {
    await composeOk(['exec', '-d', 'fake-shop', 'node', '-e', SERVERS], { files: withShop() });
    await waitFor('the misbehaving endpoints to listen', async () => {
      const { stdout } = await composeOk(['exec', '-T', 'fake-shop', 'sh', '-c', 'netstat -ltn'], { files: withShop() });
      return [HANG_PORT, FAIL_PORT].every((port) => stdout.includes(`:${port} `));
    }, 30_000);
  })());

export const endpointAddress = (port) => `http://fake-shop:${port}`;

// How many requests the endpoint on this port has had.
export async function hitsOn(port) {
  const { stdout } = await composeOk(['exec', '-T', 'fake-shop', 'sh', '-c', `cat /tmp/hits-${port} 2>/dev/null || true`],
    { files: withShop() });
  return stdout.trim().length;
}

export const clearHits = () =>
  composeOk(['exec', '-T', 'fake-shop', 'sh', '-c', `rm -f /tmp/hits-${HANG_PORT} /tmp/hits-${FAIL_PORT}`], { files: withShop() });
