// A stand-in for the email service, for local development and tests only. Messages are kept in
// memory.
//   POST /messages    {"to","subject","html","text"}: takes one email
//   GET /messages     the accepted emails, oldest first
//   DELETE /messages  forgets them
//   PUT /behaviour    {"mode":"ok"|"fail"|"hang","to"?}: refuse, or never answer, new emails (all of
//                     them, or only those to one address)
//   GET /             a page that shows the emails
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';

let messages = [];
let behaviour = { mode: 'ok' };

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (character) => ENTITIES[character]);

// The empty `sandbox` blocks the scripts of an email.
const page = () => `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Fake inbox</title></head>
<body>
<h1>Fake inbox: ${messages.length} message(s)</h1>
${messages.map(({ to, subject, html, text }) => `<article>
<h2>${escapeHtml(subject)}</h2>
<p>To: ${escapeHtml(to)}</p>
<iframe sandbox="" srcdoc="${escapeHtml(html)}" style="width: 100%; height: 20em"></iframe>
<details><summary>Plain text</summary><pre>${escapeHtml(text)}</pre></details>
</article>`).join('\n')}
</body>
</html>`;

async function handle(request, response) {
  const reply = (status, type, body) => {
    response.writeHead(status, type ? { 'content-type': type } : {});
    response.end(body);
  };
  const route = `${request.method} ${request.url}`;
  if (route === 'GET /') return reply(200, 'text/html; charset=utf-8', page());
  if (route === 'GET /messages') return reply(200, 'application/json', JSON.stringify(messages));
  if (route === 'DELETE /messages') {
    messages = [];
    return reply(204);
  }
  if (route === 'PUT /behaviour') {
    behaviour = await json(request);
    return reply(204);
  }
  if (route === 'POST /messages') {
    const { to, subject, html, text } = await json(request);
    if (behaviour.mode !== 'ok' && (!behaviour.to || behaviour.to === to)) {
      if (behaviour.mode === 'fail') reply(500);
      return;
    }
    messages.push({ to, subject, html, text });
    return reply(201);
  }
  reply(404);
}

createServer((request, response) =>
  handle(request, response).catch((error) => {
    console.error(error);
    response.writeHead(400);
    response.end();
  }),
).listen(8025, () => console.log('Fake inbox listening on port 8025'));
