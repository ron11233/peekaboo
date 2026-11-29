// The GitHub Actions workflow and the documentation of ticket #5. Nothing is started.
// Whether the workflow passes on GitHub can only be seen after a push.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { path, read } from './helpers.mjs';

const WORKFLOW = ['.github', 'workflows', 'tests.yml'];

// The workflow without comment lines and trailing comments.
function workflow() {
  assert.ok(existsSync(path(...WORKFLOW)), `${WORKFLOW.join('/')} is missing`);
  return read(...WORKFLOW)
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, '').trimEnd())
    .filter(Boolean)
    .join('\n');
}

// The indented lines under a top-level key, or its value on the same line.
function section(text, key) {
  const match = text.match(new RegExp(`^${key}:[ ]*(.*(?:\\n[ ]+.*)*)`, 'm'));
  assert.ok(match, `the workflow has no "${key}"`);
  return match[1].trim();
}

test('[R5] the workflow runs on every push, whatever the branch or files', () => {
  const on = section(workflow(), 'on');
  assert.match(on, /(^|[\s[])push\b/);
  assert.doesNotMatch(on, /(branches|tags|paths)(-ignore)?:/);
});

test('[R6] a newer push cancels the older run on the same branch', () => {
  const concurrency = section(workflow(), 'concurrency');
  assert.match(concurrency, /group:.*github\.ref\b/);
  assert.match(concurrency, /cancel-in-progress:\s*true\b/);
});

test('[R7] the workflow installs both sets of dependencies, then runs all tests', () => {
  const text = workflow();
  const command = 'node --test --test-concurrency=1 "tests/*.test.mjs"';
  assert.ok(text.includes(command), `the workflow does not run: ${command}`);
  const beforeTests = text.slice(0, text.indexOf(command));
  assert.match(beforeTests, /\bnpm ci\b/);
  assert.ok((text.match(/\bnpm ci\b/g) ?? []).length >= 2, 'npm ci must run at the root and in server');
  assert.match(text, /working-directory:\s*(\.\/)?server\b|--prefix[ =]server\b|cd server\b/);
  assert.doesNotMatch(text, /continue-on-error|\|\|\s*true/);
});

test('[R7] the workflow also runs the type check and the build', () => {
  const text = workflow();
  assert.match(text, /\bnpm run typecheck\b/);
  assert.match(text, /\bnpm run build\b/);
});

test('[R8] the workflow uses Ubuntu 24.04, Node 24 and a 30 minute time limit', () => {
  const text = workflow();
  assert.match(text, /runs-on:\s*ubuntu-24\.04\b/);
  assert.match(text, /node-version:\s*['"]?24\b/);
  assert.match(text, /timeout-minutes:\s*30\b/);
});

test('[R8] the workflow may only read the repository', () => {
  const text = workflow();
  assert.equal(section(text, 'permissions'), 'contents: read');
  assert.doesNotMatch(text, /:\s*write(-all)?\b/);
});

test('[R9][R14] the workflow takes the token from the repository secret and never prints it', () => {
  const text = workflow();
  assert.match(text, /LOCALSTACK_AUTH_TOKEN:\s*\$\{\{\s*secrets\.LOCALSTACK_AUTH_TOKEN\s*\}\}/);
  assert.doesNotMatch(text, /(echo|printf|printenv).*LOCALSTACK_AUTH_TOKEN/);
  // The resolved Compose configuration includes the token.
  assert.doesNotMatch(text, /compose.*\bconfig\b/);
});

test('[R19] the README documents the token, the test install step and CI', () => {
  const readme = read('README.md');
  assert.match(readme, /LOCALSTACK_AUTH_TOKEN/);
  assert.match(readme, /GitHub Actions/);
  const tests = readme.match(/^## Tests\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  assert.ok(tests, 'the README has no Tests section');
  assert.match(tests[1], /\bnpm ci\b/);
});
