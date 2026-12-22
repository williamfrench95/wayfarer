'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isCredentialFile, looksLikeCredentialReference, scrubSecrets } = require('../src/shared/redaction.cjs');
const { isObject, isPlainObject } = require('../src/shared/validate.cjs');

test('every recognised credential shape is scrubbed from a preview', () => {
  const value = 'abcdefghij0123456789';
  const samples = [
    `Authorization: Bearer ${value}`, `curl -H "authorization: ${value}"`, `bearer ${value}`,
    `api_key=${value}`, `"access_token": "${value}"`, `MY_CLIENT_SECRET: ${value}`, `sk-ant-${value}`, `ghp_${value}`,
    `eyJ${value}.${value}.${value}`, `-----BEGIN RSA PRIVATE KEY-----\n${value}\n-----END RSA PRIVATE KEY-----`,
  ];
  for (const sample of samples) {
    const scrubbed = scrubSecrets(`before ${sample} after`);
    assert.ok(!scrubbed.includes(value), scrubbed);
    assert.match(scrubbed, /^before .*\[redacted\].* after$/s);
    assert.equal(scrubSecrets(scrubbed), scrubbed, 'scrubbing twice changes nothing');
  }
  assert.equal(scrubSecrets('git log --oneline'), 'git log --oneline');
  assert.equal(scrubSecrets(null), 'null');
});

test('a command that names a credential file is recognised', () => {
  for (const text of ['cat .env', 'type C:\\app\\.env.local', 'cat ~/.ssh/config', 'cp id_ed25519 /tmp', 'cat /home/a/.aws/x']) {
    assert.equal(looksLikeCredentialReference(text), true, text);
  }
  for (const text of ['', null, 'cat environment.md', 'npm run build']) assert.equal(looksLikeCredentialReference(text), false);
});

test('credential files are refused by name, shape and extension', () => {
  for (const name of ['.env', '.env.local', 'Credentials.json', 'token.txt', 'id_rsa', 'server.PEM', '.npmrc', 'kubeconfig']) {
    assert.equal(isCredentialFile(name), true, name);
  }
  for (const name of ['README.md', 'tokenizer.js', 'keyboard.ts', 'environment.cjs']) assert.equal(isCredentialFile(name), false, name);
});

test('isPlainObject is isObject without class instances', () => {
  for (const value of [{}, Object.create(null)]) assert.ok(isObject(value) && isPlainObject(value));
  for (const value of [new Map(), new Date()]) assert.ok(isObject(value) && !isPlainObject(value));
  for (const value of [null, undefined, [], 'text', 1, () => {}]) assert.ok(!isObject(value) && !isPlainObject(value));
});
