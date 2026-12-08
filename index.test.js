'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { checksumFromList, configuration, execute, operationArguments, download, resolveVersion, install } = require('./index');

test('checksum list requires an exact filename', () => {
  const hash = 'a'.repeat(64);
  assert.equal(checksumFromList(`${hash}  terraform.zip\n`, 'terraform.zip'), hash);
  assert.throws(() => checksumFromList(`${hash}  other-terraform.zip\n`, 'terraform.zip'), /not found/);
});

test('download rejects insecure URLs', async () => {
  await assert.rejects(download('http://example.test/tool.zip', null, 100), /HTTPS/);
  await assert.rejects(download('https://user:password@example.test/tool.zip', null, 100), /credentials/);
});

test('configuration rejects unsafe or malformed inputs', () => {
  const original = { ...process.env };
  try {
    process.env['INPUT_PR-COMMENT'] = 'false';
    process.env.INPUT_OPERATION = 'apply';
    process.env['INPUT_AUTO-APPROVE'] = 'false';
    assert.throws(configuration, /requires auto-approve/);
    process.env.INPUT_OPERATION = 'plan';
    process.env.INPUT_ARGS = '["ok", 1]';
    assert.throws(configuration, /JSON array of strings/);
    process.env.INPUT_ARGS = '[]';
    process.env.INPUT_BACKEND = 'sometimes';
    assert.throws(configuration, /must be true or false/);
    process.env.INPUT_BACKEND = 'true';
    process.env.INPUT_OPERATION = 'terraform';
    assert.throws(configuration, /allow-raw/);
    process.env['INPUT_ALLOW-RAW'] = 'true';
    process.env.INPUT_ARGS = '["state", "list"]';
    assert.deepEqual(operationArguments(configuration()), ['state', 'list']);
    process.env['INPUT_PR-COMMENT'] = 'true';
    assert.equal(configuration().prComment, false);
    process.env.INPUT_OPERATION = 'plan';
    process.env.INPUT_ARGS = '[]';
    delete process.env['INPUT_GITHUB-TOKEN'];
    assert.throws(configuration, /github-token is required/);
    process.env['INPUT_GITHUB-TOKEN'] = 'token';
    assert.equal(configuration().prComment, true);
    process.env['INPUT_PR-COMMENT'] = 'false';
    assert.equal(configuration().prComment, false);
  } finally {
    process.env = original;
  }
});

test('resolves latest stable releases and preserves explicit versions', async () => {
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    return Buffer.from(JSON.stringify(url.includes('hashicorp')
      ? { current_version: '1.23.4' }
      : { tag_name: 'v0.75.1', draft: false, prerelease: false }));
  };
  assert.equal(await resolveVersion('terraform', 'latest', null, fetch), '1.23.4');
  assert.equal(await resolveVersion('tflint', 'latest', null, fetch), '0.75.1');
  assert.equal(await resolveVersion('terraform', '1.10.5', null, fetch), '1.10.5');
  assert.equal(calls.length, 2);
  await assert.rejects(resolveVersion('tflint', 'latest', null, async () => Buffer.from('{"tag_name":"v1.0.0-rc1","draft":false,"prerelease":true}')), /Invalid latest stable/);
  await assert.rejects(resolveVersion('terraform', 'latest', null, async () => Buffer.from('null')), /Invalid latest stable/);
  await assert.rejects(resolveVersion('terraform', 'latest', null, async () => Buffer.from('not json')), /parse/);
  await assert.rejects(resolveVersion('terraform', 'latest', null, async () => { throw new Error('network error'); }), /network error/);
});

test('custom archive bypasses latest lookup but requires and checks a digest', async () => {
  const original = { ...process.env };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'terraform-install-test-'));
  const calls = [];
  try {
    process.env['INPUT_TERRAFORM-VERSION'] = 'latest';
    process.env['INPUT_TERRAFORM-DOWNLOAD-URL'] = 'https://mirror.example/terraform.zip';
    delete process.env['INPUT_TERRAFORM-SHA256'];
    const fetch = async url => { calls.push(url); return Buffer.from('archive'); };
    await assert.rejects(install('terraform', null, temp, fetch), /sha256 is required/);
    assert.equal(calls.length, 0);
    process.env['INPUT_TERRAFORM-SHA256'] = '0'.repeat(64);
    await assert.rejects(install('terraform', null, temp, fetch), /SHA-256 mismatch/);
    assert.deepEqual(calls, ['https://mirror.example/terraform.zip']);
  } finally {
    process.env = original;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('drift uses a refresh-only plan and reports 0 and 2, but fails on errors', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'terraform-action-test-'));
  const oldOutput = process.env.GITHUB_OUTPUT;
  const oldSummary = process.env.GITHUB_STEP_SUMMARY;
  const output = path.join(temp, 'output');
  const summary = path.join(temp, 'summary');
  process.env.GITHUB_OUTPUT = output;
  process.env.GITHUB_STEP_SUMMARY = summary;
  const config = { operation: 'drift', args: [], initArgs: [], autoInit: true, backend: false, summary: true };
  try {
    assert.ok(operationArguments(config).includes('-refresh-only'));
    const calls = [];
    await execute(config, 'terraform', 'tflint', (tool, args) => {
      calls.push([tool, args]);
      return 0;
    }, async (tool, args) => {
      calls.push([tool, args]);
      return { status: 2, events: [{ type: 'resource_drift', action: 'delete', address: 'test.example' }] };
    });
    assert.ok(calls[0][1].includes('-backend=false'));
    assert.match(fs.readFileSync(output, 'utf8'), /exit-code=2\ndrift-detected=true/);
    assert.match(fs.readFileSync(summary, 'utf8'), /Drift detected\.\n\n<details>\n<summary>Detected drift \(1\)<\/summary>\n\n\| Action \| Resource \|[\s\S]*delete.*test\.example[\s\S]*<\/details>/);
    fs.writeFileSync(output, '');
    fs.writeFileSync(summary, '');
    config.autoInit = false;
    config.summary = false;
    await execute(config, 'terraform', 'tflint', () => 0);
    assert.match(fs.readFileSync(output, 'utf8'), /exit-code=0\ndrift-detected=false/);
    assert.equal(fs.readFileSync(summary, 'utf8'), '');
    await assert.rejects(execute(config, 'terraform', 'tflint', () => 1), /exit code 1/);
    config.autoInit = true;
    await assert.rejects(execute(config, 'terraform', 'tflint', () => 1), /init failed/);
  } finally {
    if (oldOutput === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOutput;
    if (oldSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = oldSummary;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('plan-destroy initializes and forwards plan arguments', async () => {
  const config = { operation: 'plan-destroy', args: ['-out=destroy.tfplan'], initArgs: [], autoInit: true, backend: false };
  const calls = [];
  await execute(config, 'terraform', 'tflint', (tool, args) => {
    calls.push([tool, args]);
    return 0;
  });
  assert.deepEqual(calls, [
    ['terraform', ['init', '-input=false', '-no-color', '-backend=false']],
    ['terraform', ['plan', '-input=false', '-no-color', '-destroy', '-out=destroy.tfplan']],
  ]);
});

test('summary labels partial failures and escapes resource addresses', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'terraform-summary-test-'));
  const previous = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = path.join(temp, 'summary');
  const config = { operation: 'apply', summary: true, autoInit: false, args: [] };
  try {
    await assert.rejects(execute(config, 'terraform', 'tflint', () => 0, async () => ({
      status: 1,
      events: [
        { type: 'apply_complete', action: 'create', address: 'test.a["<x>|y"]' },
        { type: 'apply_complete', action: 'update', address: 'test.c' },
        { type: 'apply_errored', action: 'delete', address: 'test.b' },
      ],
    })), /exit code 1/);
    const text = fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.match(text, /Operation failed/);
    assert.match(text, /<details>\n<summary>Completed changes \(2\)<\/summary>[\s\S]*test\.c[\s\S]*<\/details>/);
    assert.match(text, /<details>\n<summary>Failed resource actions \(1\)<\/summary>[\s\S]*test\.b[\s\S]*<\/details>/);
    assert.match(text, /&lt;x&gt;&#124;y/);
    config.args = ['-json=false'];
    await assert.rejects(execute(config, 'terraform', 'tflint'), /Do not pass -json/);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('PR comments work without a step summary and report failed operations', async () => {
  const calls = [];
  const commentTarget = {
    number: 8,
    marker: '<!-- terraform-operation:test -->',
    client: { request: async (method, endpoint, body) => {
      calls.push({ method, endpoint, body });
      return method === 'GET' ? [] : {};
    } },
  };
  const config = { operation: 'plan', summary: false, autoInit: false, args: [], initArgs: [], backend: true };
  await assert.rejects(execute(config, 'terraform', 'tflint', () => 0, async () => ({
    status: 1, events: [{ type: 'planned_change', action: 'delete', address: 'test.example' }],
  }), commentTarget), /exit code 1/);
  assert.equal(calls[1].method, 'POST');
  assert.match(calls[1].body.body, /Operation failed[\s\S]*delete.*test\.example/);
  calls.length = 0;
  config.autoInit = true;
  await assert.rejects(execute(config, 'terraform', 'tflint', () => 1, async () => {
    throw new Error('operation must not run');
  }, commentTarget), /init failed/);
  assert.match(calls[1].body.body, /initialization failed; the operation was not run/);
  calls.length = 0;
  config.operation = 'drift';
  await assert.rejects(execute(config, 'terraform', 'tflint', () => 2, undefined, commentTarget), /init failed/);
  assert.match(calls[1].body.body, /Operation failed/);
  assert.doesNotMatch(calls[1].body.body, /Drift detected/);
});

const terraformAvailable = spawnSync('terraform', ['version'], { stdio: 'ignore' }).status === 0;
test('passes version and plan arguments without shell parsing', { skip: !terraformAvailable }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'terraform args test-'));
  const action = path.join(__dirname, 'index.js');
  const value = 'a value with spaces & "quotes"';
  const run = (operation, args) => spawnSync(process.execPath, [action], {
    encoding: 'utf8',
    env: {
      ...process.env, GITHUB_WORKSPACE: temp, RUNNER_TEMP: temp, INPUT_OPERATION: operation,
      'INPUT_INSTALL-TERRAFORM': 'false', 'INPUT_PR-COMMENT': 'false', INPUT_BACKEND: 'false',
      INPUT_ARGS: JSON.stringify(args),
    },
  });
  try {
    fs.writeFileSync(path.join(temp, 'main.tf'), 'variable "message" {\n  type = string\n}\noutput "message" {\n  value = var.message\n}\n');
    const version = run('version', ['-json']);
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout, /"terraform_version"/);
    const plan = run('plan', [`-var=message=${value}`, '-out=plan.tfplan']);
    assert.equal(plan.status, 0, `${plan.stdout}\n${plan.stderr}`);
    const show = spawnSync('terraform', ['show', '-json', 'plan.tfplan'], { cwd: temp, encoding: 'utf8' });
    assert.equal(show.status, 0, show.stderr);
    assert.equal(JSON.parse(show.stdout).variables.message.value, value);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('runs Terraform with local state and ignores configuration-only drift', { skip: !terraformAvailable }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'terraform-action-integration-'));
  const output = path.join(temp, 'output');
  const summary = path.join(temp, 'summary');
  const file = path.join(temp, 'main.tf');
  const action = path.join(__dirname, 'index.js');
  const writeConfig = value => fs.writeFileSync(file, `resource "terraform_data" "example" {\n  input = "${value}"\n}\n`);
  const run = (operation, extra = {}) => {
    fs.writeFileSync(output, '');
    fs.writeFileSync(summary, '');
    const env = {
      ...process.env, GITHUB_WORKSPACE: temp, RUNNER_TEMP: temp, GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary, INPUT_OPERATION: operation, 'INPUT_INSTALL-TERRAFORM': 'false',
      'INPUT_PR-COMMENT': 'false', INPUT_BACKEND: 'false', ...extra,
    };
    const result = spawnSync(process.execPath, [action], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, `${operation}: ${result.stdout}\n${result.stderr}`);
    return fs.readFileSync(output, 'utf8');
  };
  try {
    writeConfig('initial');
    run('init');
    run('validate');
    run('plan');
    assert.equal(fs.readFileSync(summary, 'utf8'), '');
    run('plan', { INPUT_SUMMARY: 'true' });
    assert.match(fs.readFileSync(summary, 'utf8'), /create.*terraform_data\.example/);
    run('apply', { 'INPUT_AUTO-APPROVE': 'true', INPUT_SUMMARY: 'true' });
    assert.match(fs.readFileSync(summary, 'utf8'), /Completed changes[\s\S]*create.*terraform_data\.example/);
    run('plan-destroy', { INPUT_ARGS: '["-out=destroy.tfplan"]', INPUT_SUMMARY: 'true' });
    assert.match(fs.readFileSync(summary, 'utf8'), /Planned changes[\s\S]*delete.*terraform_data\.example/);
    const show = spawnSync('terraform', ['show', '-json', 'destroy.tfplan'], { cwd: temp, encoding: 'utf8' });
    assert.equal(show.status, 0, show.stderr);
    const plan = JSON.parse(show.stdout);
    assert.deepEqual(plan.resource_changes[0].change.actions, ['delete']);
    const state = spawnSync('terraform', ['state', 'list'], { cwd: temp, encoding: 'utf8' });
    assert.equal(state.status, 0, state.stderr);
    assert.match(state.stdout, /terraform_data\.example/);
    run('apply', { 'INPUT_AUTO-APPROVE': 'true', INPUT_SUMMARY: 'true', INPUT_ARGS: '["destroy.tfplan"]' });
    assert.match(fs.readFileSync(summary, 'utf8'), /Completed changes[\s\S]*delete.*terraform_data\.example/);
    run('apply', { 'INPUT_AUTO-APPROVE': 'true' });
    run('terraform', { 'INPUT_ALLOW-RAW': 'true', INPUT_ARGS: '["state", "list"]' });
    assert.match(run('drift', { INPUT_SUMMARY: 'true' }), /drift-detected=false/);
    assert.match(fs.readFileSync(summary, 'utf8'), /No drift detected/);
    writeConfig('changed');
    assert.match(run('drift'), /drift-detected=false/);
    run('plan', { INPUT_SUMMARY: 'true' });
    assert.match(fs.readFileSync(summary, 'utf8'), /update.*terraform_data\.example/);
    run('apply', { 'INPUT_AUTO-APPROVE': 'true', INPUT_SUMMARY: 'true' });
    assert.match(fs.readFileSync(summary, 'utf8'), /Completed changes[\s\S]*update.*terraform_data\.example/);
    run('destroy', { 'INPUT_AUTO-APPROVE': 'true', INPUT_SUMMARY: 'true' });
    assert.match(fs.readFileSync(summary, 'utf8'), /Completed changes[\s\S]*delete.*terraform_data\.example/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
