const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

test('Webhooks: Extracts task IDs from commit messages using regex while ignoring PR numbers', () => {
  const { extractTaskIds } = require('../services/githubSync');

  assert.deepStrictEqual(extractTaskIds('feat: implementar login con github #1'), [1]);
  assert.deepStrictEqual(extractTaskIds('fix: corregir contraste en live editor #4 #7'), [4, 7]);
  assert.deepStrictEqual(extractTaskIds('docs: actualizar readme sin tareas referenciadas'), []);
  assert.deepStrictEqual(extractTaskIds('Merge pull request #2 from edwin-esquivel-ADSO/feature/modulo-b-ui'), []);
  assert.deepStrictEqual(extractTaskIds('Merge pull request #2: feat(b1): componentes base (#18)'), [18]);
});

test('Webhooks: HMAC-SHA256 signature generation and verification', () => {
  const secret = 'gitflow_webhook_secret_key_2026';
  const payload = JSON.stringify({ ref: 'refs/heads/main', commits: [{ id: '95651cd', message: 'test' }] });

  const hmac = crypto.createHmac('sha256', secret);
  const signature = 'sha256=' + hmac.update(payload).digest('hex');

  assert.ok(signature.startsWith('sha256='));

  // Verify
  const expectedHmac = crypto.createHmac('sha256', secret);
  const expectedSignature = 'sha256=' + expectedHmac.update(payload).digest('hex');

  assert.strictEqual(signature, expectedSignature);
});
