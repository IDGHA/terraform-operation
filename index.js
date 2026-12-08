'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { spawn, spawnSync } = require('node:child_process');
const readline = require('node:readline');
const { githubClient, findPullRequest, commentMarker, updatePullRequestComment } = require('./github');

const OPERATIONS = new Set(['init', 'validate', 'fmt', 'lint', 'plan', 'plan-destroy', 'drift', 'apply', 'destroy', 'output', 'show', 'version', 'terraform']);
const INITIALIZED_OPERATIONS = new Set(['validate', 'plan', 'plan-destroy', 'drift', 'apply', 'destroy', 'output', 'show']);
const SUMMARY_OPERATIONS = new Set(['plan', 'plan-destroy', 'drift', 'apply', 'destroy']);
const DEFAULTS = {
  'working-directory': '.', 'terraform-version': 'latest', 'tflint-version': 'latest',
  'install-terraform': 'true', 'install-tflint': 'true', 'auto-init': 'true',
  backend: 'true', 'init-args': '[]', args: '[]', 'auto-approve': 'false', 'allow-raw': 'false', summary: 'false', 'pr-comment': 'true',
  'comment-author': 'github-actions[bot]',
};

function input(name) {
  const value = process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return value === undefined || value === '' ? (DEFAULTS[name] ?? '') : value.trim();
}

function booleanInput(name) {
  const value = input(name).toLowerCase();
  if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`);
  return value === 'true';
}

function arrayInput(name) {
  let value;
  try {
    value = JSON.parse(input(name));
  } catch {
    throw new Error(`${name} must be a JSON array of strings`);
  }
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`${name} must be a JSON array of strings`);
  }
  return value;
}

function configuration() {
  const operation = input('operation').toLowerCase();
  if (!OPERATIONS.has(operation)) throw new Error(`Unsupported operation: ${operation || '(empty)'}`);
  const directory = path.resolve(process.env.GITHUB_WORKSPACE || process.cwd(), input('working-directory'));
  if (!fs.statSync(directory).isDirectory()) throw new Error(`Working directory is not a directory: ${directory}`);
  const caPath = input('ca-certificate');
  const ca = caPath ? fs.readFileSync(path.resolve(process.env.GITHUB_WORKSPACE || process.cwd(), caPath)) : null;
  const autoApprove = booleanInput('auto-approve');
  if ((operation === 'apply' || operation === 'destroy') && !autoApprove) {
    throw new Error(`${operation} requires auto-approve: true`);
  }
  const args = arrayInput('args');
  const requestedPrComment = booleanInput('pr-comment');
  const prComment = requestedPrComment && SUMMARY_OPERATIONS.has(operation);
  if (requestedPrComment && !prComment) console.log(`PR comments are not supported for ${operation}; skipping.`);
  if (prComment && !input('github-token')) throw new Error('github-token is required when pr-comment is enabled');
  if (operation === 'terraform' && (!booleanInput('allow-raw') || args.length === 0)) {
    throw new Error('terraform requires allow-raw: true and a non-empty args array');
  }
  return {
    operation, directory, ca, caPath: caPath ? path.resolve(process.env.GITHUB_WORKSPACE || process.cwd(), caPath) : '',
    autoInit: booleanInput('auto-init'), backend: booleanInput('backend'),
    installTerraform: booleanInput('install-terraform'), installTflint: booleanInput('install-tflint'),
    summary: booleanInput('summary'), prComment, githubToken: input('github-token'), commentAuthor: input('comment-author'),
    initArgs: arrayInput('init-args'), args,
  };
}

function platform() {
  const systems = { win32: 'windows', linux: 'linux', darwin: 'darwin' };
  const architectures = { x64: 'amd64', arm64: 'arm64', ia32: '386' };
  const system = systems[process.platform];
  const arch = architectures[process.arch];
  if (!system || !arch) throw new Error(`Unsupported platform: ${process.platform}/${process.arch}`);
  return { system, arch };
}

function download(url, ca, limit, redirects = 0) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw new Error('Download URLs must use HTTPS and must not contain credentials');
      }
      if (redirects > 5) throw new Error('Too many download redirects');
    } catch (error) {
      reject(error);
      return;
    }
    const options = { headers: { 'User-Agent': 'terraform-operation-action' } };
    if (ca) options.ca = [...(tls.getCACertificates ? tls.getCACertificates('default') : tls.rootCertificates), ca];
    const request = https.get(parsed, options, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        download(new URL(response.headers.location, parsed).toString(), ca, limit, redirects + 1).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Download failed with HTTP ${response.statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > limit) {
          response.destroy(new Error('Download exceeded size limit'));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.setTimeout(120000, () => request.destroy(new Error('Download timed out')));
    request.on('error', reject);
  });
}

function checksumFromList(contents, filename) {
  for (const line of contents.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match && match[2] === filename) return match[1].toLowerCase();
  }
  throw new Error(`Checksum not found for ${filename}`);
}

function extractExecutable(archive, directory, name) {
  const executable = process.platform === 'win32' ? `${name}.exe` : name;
  const target = path.join(directory, executable);
  const fd = fs.openSync(target, 'w', 0o700);
  let result;
  try {
    const command = process.platform === 'win32' ? 'tar' : 'unzip';
    const args = process.platform === 'win32' ? ['-xOf', archive, executable] : ['-p', archive, executable];
    result = spawnSync(command, args, { stdio: ['ignore', fd, 'pipe'] });
  } finally {
    fs.closeSync(fd);
  }
  if (result.error) throw result.error;
  if (result.status !== 0 || fs.statSync(target).size === 0) {
    throw new Error(`Could not extract ${executable}: ${result.stderr.toString().trim()}`);
  }
  return target;
}

async function resolveVersion(name, requested, ca, fetch = download) {
  if (requested !== 'latest') {
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(requested)) throw new Error(`Invalid ${name}-version`);
    return requested;
  }
  const url = name === 'terraform' ? 'https://checkpoint-api.hashicorp.com/v1/check/terraform'
    : 'https://api.github.com/repos/terraform-linters/tflint/releases/latest';
  const data = await fetch(url, ca, 1024 * 1024);
  let release;
  try {
    release = JSON.parse(data.toString('utf8'));
  } catch {
    throw new Error(`Could not parse latest ${name} release metadata`);
  }
  const tag = release && release.tag_name;
  const version = name === 'terraform' ? release?.current_version : (typeof tag === 'string' ? tag.replace(/^v/, '') : undefined);
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
      (name === 'tflint' && (release.draft !== false || release.prerelease !== false))) {
    throw new Error(`Invalid latest stable ${name} release metadata`);
  }
  return version;
}

async function install(name, ca, temp, fetch = download) {
  const requested = input(`${name}-version`);
  const customUrl = input(`${name}-download-url`);
  let checksum = input(`${name}-sha256`).toLowerCase();
  if (customUrl && !checksum) throw new Error(`${name}-sha256 is required with ${name}-download-url`);
  if (checksum && !/^[a-f0-9]{64}$/.test(checksum)) throw new Error(`${name}-sha256 must be a SHA-256 hex digest`);
  let url = customUrl;
  if (!customUrl) {
    const version = await resolveVersion(name, requested, ca, fetch);
    console.log(`Installing ${name} ${version}`);
    const { system, arch } = platform();
    const filename = name === 'terraform'
      ? `terraform_${version}_${system}_${arch}.zip`
      : `tflint_${system}_${arch}.zip`;
    const base = name === 'terraform'
      ? `https://releases.hashicorp.com/terraform/${version}`
      : `https://github.com/terraform-linters/tflint/releases/download/v${version}`;
    url = `${base}/${filename}`;
    const checksumName = name === 'terraform' ? `terraform_${version}_SHA256SUMS` : 'checksums.txt';
    if (!checksum) checksum = checksumFromList((await fetch(`${base}/${checksumName}`, ca, 1024 * 1024)).toString('utf8'), filename);
  }
  const archive = await fetch(url, ca, 200 * 1024 * 1024);
  const actual = crypto.createHash('sha256').update(archive).digest('hex');
  if (actual !== checksum) throw new Error(`${name} archive SHA-256 mismatch`);
  const archivePath = path.join(temp, `${name}.zip`);
  fs.writeFileSync(archivePath, archive);
  return extractExecutable(archivePath, temp, name);
}

function runCommand(executable, args, config) {
  const env = commandEnvironment(config);
  const token = crypto.randomUUID();
  console.log(`::stop-commands::${token}`);
  const result = spawnSync(executable, args, { cwd: config.directory, env, stdio: 'inherit', windowsHide: true });
  console.log(`::${token}::`);
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${path.basename(executable)} terminated by ${result.signal}`);
  return result.status;
}

function commandEnvironment(config) {
  const env = { ...process.env, TF_IN_AUTOMATION: 'true', TF_INPUT: '0' };
  delete env['INPUT_GITHUB-TOKEN'];
  if (config.caPath) {
    env.SSL_CERT_FILE = config.caPath;
    env.CURL_CA_BUNDLE = config.caPath;
    env.REQUESTS_CA_BUNDLE = config.caPath;
  }
  return env;
}

async function runSummaryCommand(executable, args, config) {
  const events = [];
  let versionSeen = false;
  let parseError;
  const token = crypto.randomUUID();
  console.log(`::stop-commands::${token}`);
  try {
    const child = spawn(executable, [args[0], '-json', ...args.slice(1)], {
      cwd: config.directory, env: commandEnvironment(config), stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
    });
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        parseError = 'Terraform produced invalid JSON output';
        return;
      }
      if (event.type === 'version') {
        versionSeen = true;
        if (!/^[01]\./.test(event.ui || '')) parseError = 'Unsupported Terraform JSON UI version';
      }
      if (typeof event['@message'] === 'string') console.log(event['@message']);
      if (event.type === 'diagnostic' && event.diagnostic && event.diagnostic.detail) {
        console.log(event.diagnostic.detail);
      }
      const field = event.type === 'planned_change' || event.type === 'resource_drift' ? event.change
        : event.type === 'apply_complete' || event.type === 'apply_errored' ? event.hook : null;
      if (field) {
        if (typeof field.resource?.addr !== 'string' || typeof field.action !== 'string') {
          parseError = 'Terraform returned an incomplete resource change event';
        } else if (field.action !== 'noop') {
          events.push({ type: event.type, address: field.resource.addr, action: field.action });
        }
      } else if (['planned_change', 'resource_drift', 'apply_complete', 'apply_errored'].includes(event.type)) {
        parseError = 'Terraform returned an incomplete resource change event';
      }
    });
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status, signal) => resolve({ status, signal }));
    });
    if (result.signal) throw new Error(`${path.basename(executable)} terminated by ${result.signal}`);
    return { status: result.status, events, error: parseError || (!versionSeen ? 'Terraform did not produce JSON UI output' : '') };
  } finally {
    console.log(`::${token}::`);
  }
}

function initArguments(config) {
  return ['init', '-input=false', '-no-color', ...(config.backend ? [] : ['-backend=false']), ...config.initArgs];
}

function operationArguments(config) {
  const args = config.args;
  switch (config.operation) {
    case 'init': return [...initArguments(config), ...args];
    case 'lint': return args;
    case 'terraform': return args;
    case 'fmt': return ['fmt', ...args];
    case 'version': return ['version', ...args];
    case 'drift': return ['plan', '-input=false', '-no-color', '-refresh-only', '-detailed-exitcode', ...args];
    case 'apply':
    case 'destroy': return [config.operation, '-input=false', '-no-color', '-auto-approve', ...args];
    case 'plan': return ['plan', '-input=false', '-no-color', ...args];
    case 'plan-destroy': return ['plan', '-input=false', '-no-color', '-destroy', ...args];
    default: return [config.operation, '-no-color', ...args];
  }
}

function writeOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function renderSummary(config, result) {
  const failed = result.initFailed || (result.status !== 0 && !(config.operation === 'drift' && result.status === 2));
  const escape = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\|/g, '&#124;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
  let text = `## Terraform ${config.operation}\n\n`;
  if (failed) text += `**Operation failed** (exit code ${result.status}); results may be incomplete.\n\n`;
  if (result.initFailed) text += '**Terraform initialization failed; the operation was not run.**\n\n';
  if (config.operation === 'drift' && !failed) text += `${result.status === 2 ? 'Drift detected.' : 'No drift detected.'}\n\n`;
  if (result.error) text += '**Resource summary unavailable or incomplete.**\n\n';
  const sections = [
    ['resource_drift', 'Detected drift'],
    ['planned_change', 'Planned changes'],
    ['apply_complete', 'Completed changes'],
    ['apply_errored', 'Failed resource actions'],
  ];
  let count = 0;
  for (const [type, title] of sections) {
    const changes = result.events.filter(event => event.type === type);
    if (!changes.length) continue;
    count += changes.length;
    text += `<details>\n<summary>${title} (${changes.length})</summary>\n\n| Action | Resource |\n| --- | --- |\n`;
    for (const change of changes) text += `| ${escape(change.action)} | <code>${escape(change.address)}</code> |\n`;
    text += '\n</details>\n\n';
  }
  if (!count && !failed && !result.error) text += 'No resource changes reported.\n\n';
  return text;
}

async function main() {
  const config = configuration();
  let commentTarget;
  if (config.prComment) {
    const client = githubClient(config.githubToken, config.ca);
    if (!process.env.GITHUB_EVENT_PATH) throw new Error('GITHUB_EVENT_PATH is required when pr-comment is enabled');
    const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const number = await findPullRequest(client, process.env.GITHUB_EVENT_NAME || '', event);
    if (number) {
      commentTarget = { client, number, author: config.commentAuthor, marker: commentMarker(config, path.resolve(process.env.GITHUB_WORKSPACE || process.cwd())) };
    } else {
      console.log('No associated open pull request found; skipping PR comment.');
    }
  }
  const temp = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'terraform-operation-'));
  try {
    const needsTerraform = config.operation !== 'lint';
    const terraform = needsTerraform && config.installTerraform ? await install('terraform', config.ca, temp) : 'terraform';
    const tflint = config.operation === 'lint' && config.installTflint ? await install('tflint', config.ca, temp) : 'tflint';
    await execute(config, terraform, tflint, runCommand, runSummaryCommand, commentTarget);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function execute(config, terraform, tflint, runner = runCommand, summaryRunner = runSummaryCommand, commentTarget) {
  const useSummary = config.summary && SUMMARY_OPERATIONS.has(config.operation);
  const useReport = useSummary || !!commentTarget;
  if (useSummary && !process.env.GITHUB_STEP_SUMMARY) throw new Error('GITHUB_STEP_SUMMARY is required when summary is enabled');
  if (useReport && config.args.some(arg => /^-+json(?:=|$)/.test(arg))) {
    throw new Error('Do not pass -json when summary or PR comment is enabled');
  }
  async function publish(result) {
    if (!useReport) return;
    const summary = renderSummary(config, result);
    if (useSummary) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (commentTarget) await updatePullRequestComment(commentTarget.client, commentTarget.number, commentTarget.marker, summary, commentTarget.author);
  }
  if (config.autoInit && INITIALIZED_OPERATIONS.has(config.operation)) {
    const status = runner(terraform, initArguments(config), config);
    if (status !== 0) {
      await publish({ status, events: [], initFailed: true });
      throw new Error(`Terraform init failed with exit code ${status}`);
    }
  }
  const result = useReport
    ? await summaryRunner(terraform, operationArguments(config), config)
    : { status: runner(config.operation === 'lint' ? tflint : terraform, operationArguments(config), config) };
  const status = result.status;
  writeOutput('exit-code', status);
  await publish(result);
  if (result.error) throw new Error(result.error);
  if (config.operation === 'drift' && (status === 0 || status === 2)) {
    const drift = status === 2;
    writeOutput('drift-detected', String(drift));
    return;
  }
  if (status !== 0) throw new Error(`${config.operation} failed with exit code ${status}`);
}

if (require.main === module) {
  main().catch(error => {
    const message = String(error.message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    console.error(`::error::${message}`);
    process.exitCode = 1;
  });
}

module.exports = { configuration, checksumFromList, operationArguments, initArguments, download, execute, resolveVersion, install };
