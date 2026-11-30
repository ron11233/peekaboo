// The GitHub Actions workflow of ticket #5. Nothing is started.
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

test('[R9][R14] the workflow takes the token from the repository secret and never prints it', () => {
  const text = workflow();
  assert.match(text, /LOCALSTACK_AUTH_TOKEN:\s*\$\{\{\s*secrets\.LOCALSTACK_AUTH_TOKEN\s*\}\}/);
  assert.doesNotMatch(text, /(echo|printf|printenv).*LOCALSTACK_AUTH_TOKEN/);
  // The resolved Compose configuration includes the token.
  assert.doesNotMatch(text, /compose.*\bconfig\b/);
});
