'use strict';

const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('node:path');
const { test } = require('node:test');
const { findPullRequest, commentMarker, updatePullRequestComment, githubClient } = require('./github');

test('finds triggered and workflow-associated PRs without a branch lookup', async () => {
  const client = { request: () => { throw new Error('Unexpected API request'); } };
  assert.equal(await findPullRequest(client, 'pull_request', { pull_request: { number: 42 } }), 42);
  assert.equal(await findPullRequest(client, 'workflow_run', { workflow_run: { pull_requests: [{ number: 12 }] } }), 12);
  await assert.rejects(findPullRequest(client, 'workflow_run', { workflow_run: { pull_requests: [{ number: 1 }, { number: 2 }] } }), /multiple/);
  await assert.rejects(findPullRequest(client, 'pull_request', {}), /missing/);
});

test('finds exact source branch and repository or skips when no PR exists', async () => {
  const requests = [];
  const client = { request: async (method, endpoint) => {
    requests.push([method, endpoint]);
    return [
      { number: 9, head: { ref: 'feature/example', repo: { full_name: 'owner/other' } } },
      { number: 10, head: { ref: 'feature/example', repo: { full_name: 'owner/repo' } } },
    ];
  } };
  const env = { GITHUB_REF: 'refs/heads/feature/example', GITHUB_REPOSITORY: 'owner/repo' };
  assert.equal(await findPullRequest(client, 'push', {}, env), 10);
  assert.match(requests[0][1], /head=owner%3Afeature%2Fexample/);
  assert.equal(await findPullRequest({ request: async () => [] }, 'push', {}, env), null);
  assert.equal(await findPullRequest(client, 'push', {}, { ...env, GITHUB_REF: 'refs/tags/v1' }), null);
  await assert.rejects(findPullRequest({ request: async () => [
    { number: 1, head: { ref: 'feature/example', repo: { full_name: 'owner/repo' } } },
    { number: 2, head: { ref: 'feature/example', repo: { full_name: 'owner/repo' } } },
  ] }, 'push', {}, env), /Multiple open pull requests/);
});

test('uses workflow run head repository for branch lookup', async () => {
  const client = { request: async (method, endpoint) => {
    assert.match(endpoint, /head=fork-owner%3Abranch/);
    return [{ number: 3, head: { ref: 'branch', repo: { full_name: 'fork-owner/repo' } } }];
  } };
  assert.equal(await findPullRequest(client, 'workflow_run', {
    workflow_run: { pull_requests: [], head_branch: 'branch', head_repository: { full_name: 'fork-owner/repo' } },
  }), 3);
});

test('updates only the action bot comment, searches all pages, and creates when absent', async () => {
  const marker = commentMarker({ operation: 'plan', directory: path.resolve('project') }, process.cwd());
  const calls = [];
  const client = { request: async (method, endpoint, body) => {
    calls.push({ method, endpoint, body });
    if (endpoint.endsWith('page=1')) return Array.from({ length: 100 }, () => ({ user: { login: 'other' }, body: `${marker}\nspoof` }));
    if (endpoint.endsWith('page=2')) return [{ id: 123, user: { login: 'github-actions[bot]' }, body: `${marker}\nold` }];
    return {};
  } };
  await updatePullRequestComment(client, 7, marker, 'new summary');
  assert.equal(calls[2].method, 'PATCH');
  assert.equal(calls[2].endpoint, '/issues/comments/123');
  assert.equal(calls[2].body.body, `${marker}\nnew summary`);
  const create = [];
  await updatePullRequestComment({ request: async (method, endpoint, body) => {
    create.push({ method, endpoint, body });
    return method === 'GET' ? [] : {};
  } }, 7, marker, 'summary');
  assert.equal(create[1].method, 'POST');
  assert.equal(create[1].endpoint, '/issues/7/comments');
  const custom = [];
  await updatePullRequestComment({ request: async (method, endpoint) => {
    custom.push([method, endpoint]);
    return method === 'GET' ? [{ id: 44, user: { login: 'custom-bot[bot]' }, body: `${marker}\nold` }] : {};
  } }, 7, marker, 'summary', 'custom-bot[bot]');
  assert.deepEqual(custom[1], ['PATCH', '/issues/comments/44']);
  assert.notEqual(marker, commentMarker({ operation: 'drift', directory: path.resolve('project') }, process.cwd()));
  assert.notEqual(marker, commentMarker({ operation: 'plan', directory: path.resolve('other') }, process.cwd()));
  await assert.rejects(updatePullRequestComment({ request: async () => [
    { id: 1, user: { login: 'github-actions[bot]' }, body: `${marker}\na` },
    { id: 2, user: { login: 'github-actions[bot]' }, body: `${marker}\nb` },
  ] }, 7, marker, 'summary'), /Multiple matching/);
});

test('validates API configuration before making requests', () => {
  assert.throws(() => githubClient('token', null, { GITHUB_API_URL: 'http://example.test', GITHUB_REPOSITORY: 'owner/repo' }), /HTTPS/);
  assert.throws(() => githubClient('', null, { GITHUB_REPOSITORY: 'owner/repo' }), /github-token/);
  assert.throws(() => githubClient('token', null, { GITHUB_REPOSITORY: 'bad' }), /GITHUB_REPOSITORY/);
});

test('GitHub API client sends authenticated requests and surfaces HTTP errors', async () => {
  const original = https.request;
  const calls = [];
  let status = 200;
  try {
    https.request = (url, options, callback) => {
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.write = data => { request.body = data; };
      request.end = () => {
        calls.push({ url, options, body: request.body });
        const response = new PassThrough();
        response.statusCode = status;
        callback(response);
        response.end(JSON.stringify({ id: 1 }));
      };
      return request;
    };
    const client = githubClient('secret-token', null, { GITHUB_API_URL: 'https://github.example/api/v3', GITHUB_REPOSITORY: 'owner/repo' });
    assert.deepEqual(await client.request('POST', '/issues/3/comments', { body: 'hello' }), { id: 1 });
    assert.equal(calls[0].url, 'https://github.example/api/v3/repos/owner/repo/issues/3/comments');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer secret-token');
    assert.deepEqual(JSON.parse(calls[0].body), { body: 'hello' });
    status = 403;
    await assert.rejects(client.request('GET', '/pulls'), error => /HTTP 403/.test(error.message) && !error.message.includes('secret-token'));
  } finally {
    https.request = original;
  }
});
