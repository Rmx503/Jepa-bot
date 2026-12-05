import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInviteCode, isOnlyInvite } from '../src/lib/invite.js';

test('links de grupo', () => {
  assert.equal(parseInviteCode('https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv'), 'AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(parseInviteCode('únete: chat.whatsapp.com/invite/AbCdEfGhIjKlMnOpQrStUv ya'), 'AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(parseInviteCode('https://whatsapp.com/channel/0029VaAbCdEfGhIjKlMnOp12'), null);
  assert.ok(isOnlyInvite('  https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv '));
  assert.ok(!isOnlyInvite('mira https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv'));
});
