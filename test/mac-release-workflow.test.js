'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const yaml = require('js-yaml');

const workflow = yaml.load(fs.readFileSync(require.resolve('../.github/workflows/mac-release.yml'), 'utf8'));

test('the signed release workflow is manual, main-only, least-privilege and artifact-only', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.permissions, {contents:'read'});
  const job = workflow.jobs.release;
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(job.environment.name, 'mac-release');
  assert.equal(job['runs-on'], 'macos-15');
  assert.equal(job['timeout-minutes'], 90);
  const actions = job.steps.filter(step => step.uses);
  assert.equal(actions.length, 3);
  for (const step of actions) assert.match(step.uses, /^[^@]+@[a-f0-9]{40}(?:\s+# v\d+\.\d+\.\d+)?$/);
  assert.equal(job.steps.some(step => /gh release create|--publish always|contents: write/.test(step.run || '')), false);
  assert(job.steps.some(step => step.uses?.startsWith('actions/upload-artifact@')));
  assert(job.steps.some(step => step.if === 'always()' && /delete-keychain/.test(step.run || '')));
  assert(job.steps.findIndex(step => step.if === 'always()') < job.steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@')));
});

test('private signing material is confined to the setup steps and removed after use', () => {
  const job = workflow.jobs.release;
  const secretSteps = job.steps.filter(step => /\$\{\{ secrets\./.test(JSON.stringify(step.env || {})));
  assert.equal(secretSteps.length, 3);
  const credentials = secretSteps.find(step => /security import/.test(step.run || ''));
  assert(credentials);
  assert.match(credentials.run, /security create-keychain/);
  assert.match(credentials.run, /security set-key-partition-list/);
  assert.match(credentials.run, /notarytool store-credentials/);
  assert.match(credentials.run, /rm -f/);
  assert(job.steps.some(step => /Missing mac-release environment secret/.test(step.run || '')));
  assert.equal(job.steps.find(step => /npm run release:mac -- --check/.test(step.run || '')).env?.APPLE_KEYCHAIN, undefined);
});
