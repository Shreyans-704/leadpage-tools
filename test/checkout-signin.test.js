import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('pricing CTAs gate checkout behind Clerk sign-in', () => {
  // All three paid entry points route through the gate
  assert.match(html, /openModal\("pro_monthly", this\)/);
  assert.match(html, /openModal\("setup", this\)/);
  assert.match(html, /openModal\("founding_setup", this\)/);
  // Gate waits for Clerk, then branches on session
  const gate = html.slice(html.indexOf('function openModal(product, btn)'));
  assert.ok(gate.indexOf('ensureClerk()') < gate.indexOf('showCheckoutModal(product)'),
    'Clerk session is checked before payment modal can show');
  assert.match(gate, /if \(clerk\.user\)\{[^}]*showCheckoutModal\(product\)/s);
  assert.match(gate, /clerk\.openSignIn\(\{/);
  // Signed-out sign-in returns to resume the chosen plan
  assert.match(gate, /forceRedirectUrl: back/);
  assert.match(html, /checkout=\(pro_monthly\|setup\|founding_setup\)/);
  assert.match(html, /if \(!clerk\.user\) return;/);
});
