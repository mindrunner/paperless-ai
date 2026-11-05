// Run with: node --test --test-force-exit test/*.test.js
//
// Checks who may use the setup wizard. The setup creates the login user and
// writes the Paperless and AI credentials, so after the first user exists it
// must require a login.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const repoRoot = path.join(__dirname, '..');

// The app keeps its database and .env under <cwd>/data. Use a throwaway
// directory so the tests never touch a real installation.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperless-ai-test-'));
process.chdir(workDir);
process.env.JWT_SECRET = 'test-jwt-secret';

const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const documentModel = require(path.join(repoRoot, 'models/document.js'));
const setupRoutes = require(path.join(repoRoot, 'routes/setup.js'));

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(repoRoot, 'views'));
  app.use(express.json());
  app.use(cookieParser());
  app.use('/', setupRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
  documentModel.closeDatabase();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const postSetup = (body, headers = {}) =>
  fetch(`${baseUrl}/setup`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const usernames = async () => (await documentModel.getUsers()).map((u) => u.username).sort();

// No Paperless URL or token is sent, so a request that reaches the setup
// handler stops at the Paperless connection check with this error. That is
// how the tests tell "handler ran" apart from "request was refused".
const PAPERLESS_ERROR = 'Failed to initialize connection to Paperless-ngx. Please check URL and Token.';

test('fresh install: setup works without a login', async () => {
  assert.equal(documentModel.countUsers(), 0);

  const res = await postSetup({ username: 'admin', password: 'secret' });

  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, PAPERLESS_ERROR);
});

test('once a user exists, setup without a login is refused', async () => {
  assert.equal(await documentModel.addUser('admin', 'hash-admin'), true);

  const post = await postSetup({ username: 'attacker', password: 'x' });
  assert.equal(post.status, 302);
  assert.equal(post.headers.get('location'), '/login');

  const get = await fetch(`${baseUrl}/setup`, { redirect: 'manual' });
  assert.equal(get.status, 302);
  assert.equal(get.headers.get('location'), '/login');

  // Paths that only start with "setup" are not part of the setup exception
  const lookalike = await fetch(`${baseUrl}/setupx`, { redirect: 'manual' });
  assert.equal(lookalike.status, 302);
  assert.equal(lookalike.headers.get('location'), '/login');

  assert.deepEqual(await usernames(), ['admin']);
});

test('a forged or invalid token does not open the setup', async () => {
  const forged = jwt.sign({ id: 1, username: 'admin' }, 'some-other-secret');

  const res = await postSetup(
    { username: 'attacker', password: 'x' },
    { Cookie: `jwt=${forged}` }
  );

  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login');
  assert.deepEqual(await usernames(), ['admin']);
});

test('a logged-in user can still run the setup', async () => {
  const token = jwt.sign({ id: 1, username: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const res = await postSetup(
    { username: 'admin', password: 'secret' },
    { Cookie: `jwt=${token}` }
  );

  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, PAPERLESS_ERROR);
});

test('addUser keeps existing users', async () => {
  assert.equal(await documentModel.addUser('second', 'hash-second'), true);
  assert.deepEqual(await usernames(), ['admin', 'second']);

  // Same username again: new password, no duplicate row, other users stay
  assert.equal(await documentModel.addUser('admin', 'hash-admin-new'), true);
  assert.deepEqual(await usernames(), ['admin', 'second']);
  assert.equal((await documentModel.getUser('admin')).password, 'hash-admin-new');
  assert.equal(documentModel.countUsers(), 2);
});
