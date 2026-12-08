'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const path = require('node:path');
const tls = require('node:tls');

function githubClient(token, ca, environment = process.env) {
  const api = new URL(environment.GITHUB_API_URL || 'https://api.github.com');
  if (api.protocol !== 'https:' || api.username || api.password || api.search || api.hash) {
    throw new Error('GITHUB_API_URL must be an HTTPS URL without credentials, query, or fragment');
  }
  const repository = environment.GITHUB_REPOSITORY || '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('GITHUB_REPOSITORY must identify the owner and repository');
  }
  if (!token) throw new Error('github-token is required when pr-comment is enabled');
  const base = `${api.toString().replace(/\/$/, '')}/repos/${repository.split('/').map(encodeURIComponent).join('/')}`;

  async function request(method, endpoint, body) {
    const options = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'terraform-operation-action',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    };
    if (ca) options.ca = [...(tls.getCACertificates ? tls.getCACertificates('default') : tls.rootCertificates), ca];
    const data = body === undefined ? null : JSON.stringify(body);
    if (data !== null) {
      options.headers['Content-Type'] = 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(data);
    }
    return new Promise((resolve, reject) => {
      const req = https.request(`${base}${endpoint}`, options, response => {
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 10 * 1024 * 1024) response.destroy(new Error('GitHub API response exceeded size limit'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`GitHub API ${method} failed with HTTP ${response.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('GitHub API returned invalid JSON'));
          }
        });
      });
      req.setTimeout(30000, () => req.destroy(new Error('GitHub API request timed out')));
      req.on('error', reject);
      if (data !== null) req.write(data);
      req.end();
    });
  }
  return { request };
}

async function findPullRequest(client, eventName, event, environment = process.env) {
  if (/^pull_request(?:_target)?$/.test(eventName)) {
    const number = event.pull_request?.number || event.number;
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('Pull request event is missing its PR number');
    return number;
  }
  if (eventName === 'workflow_run' && Array.isArray(event.workflow_run?.pull_requests)) {
    const pulls = event.workflow_run.pull_requests;
    if (pulls.length > 1) throw new Error('Workflow run is associated with multiple pull requests');
    if (pulls.length === 1) {
      if (!Number.isSafeInteger(pulls[0].number) || pulls[0].number < 1) throw new Error('Associated pull request has an invalid number');
      return pulls[0].number;
    }
  }
  const workflow = eventName === 'workflow_run' ? event.workflow_run : null;
  const branch = workflow ? workflow.head_branch : (environment.GITHUB_REF || '').startsWith('refs/heads/')
    ? environment.GITHUB_REF.slice('refs/heads/'.length) : '';
  const headRepo = workflow ? workflow.head_repository?.full_name : environment.GITHUB_REPOSITORY;
  if (!branch) return null;
  if (!headRepo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(headRepo)) {
    throw new Error('Cannot determine the source repository for PR lookup');
  }
  const found = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ state: 'open', head: `${headRepo.split('/')[0]}:${branch}`, per_page: '100', page: String(page) });
    const pulls = await client.request('GET', `/pulls?${query}`);
    if (!Array.isArray(pulls)) throw new Error('GitHub API returned an invalid pull request list');
    for (const pull of pulls) {
      if (pull.head?.ref === branch && pull.head?.repo?.full_name?.toLowerCase() === headRepo.toLowerCase()) {
        if (!Number.isSafeInteger(pull.number) || pull.number < 1) throw new Error('GitHub returned an invalid pull request number');
        found.push(pull.number);
      }
    }
    if (pulls.length < 100) break;
  }
  if (found.length > 1) throw new Error('Multiple open pull requests match the source branch');
  return found[0] || null;
}

function commentMarker(config, workspace) {
  const directory = path.relative(workspace, config.directory).split(path.sep).join('/');
  const key = crypto.createHash('sha256').update(`${config.operation}\0${directory}`).digest('hex');
  return `<!-- terraform-operation:${key} -->`;
}

async function updatePullRequestComment(client, number, marker, summary, author = 'github-actions[bot]') {
  const body = `${marker}\n${summary}`;
  let existing;
  for (let page = 1; ; page++) {
    const comments = await client.request('GET', `/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(comments)) throw new Error('GitHub API returned an invalid comment list');
    const matches = comments.filter(comment => comment.user?.login?.toLowerCase() === author.toLowerCase() && typeof comment.body === 'string' && comment.body.startsWith(`${marker}\n`));
    if (matches.length > 1 || (existing && matches.length)) throw new Error('Multiple matching action comments found on the pull request');
    if (matches.length) existing = matches[0];
    if (comments.length < 100) break;
  }
  if (existing) {
    if (!Number.isSafeInteger(existing.id) || existing.id < 1) throw new Error('GitHub returned an invalid comment ID');
    await client.request('PATCH', `/issues/comments/${existing.id}`, { body });
  } else {
    await client.request('POST', `/issues/${number}/comments`, { body });
  }
}

module.exports = { githubClient, findPullRequest, commentMarker, updatePullRequestComment };
