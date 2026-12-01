// Regression: v3.3.22-3.3.45 shipped rsms-login.html with the firebase-auth
// script tag unclosed, so the HTML parser swallowed the following
// firebase-functions tag as bogus attributes of the auth tag. The functions
// SDK never loaded, checkPIN silently fell back to the local check, and under
// the strict rules no PIN could ever verify ("Incorrect PIN" for everyone).
// Same class of bug: the PIN field's onkeydown carried \' escapes inside an
// HTML attribute, throwing "Invalid or unexpected token" on Enter.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const PAGES = fs.readdirSync('.').filter(f => f.endsWith('.html'));

test('every script tag in every page parses as its own element', () => {
  for (const page of PAGES) {
    const dom = new JSDOM(fs.readFileSync(page, 'utf8'), { runScripts: 'outside-only' });
    const scripts = [...dom.window.document.querySelectorAll('script')];
    for (const s of scripts) {
      const bad = [...s.attributes].find(a => a.name.includes('<'));
      assert.ok(!bad, page + ': a script tag swallowed the next tag as an attribute (unclosed script tag)');
    }
  }
});

test('login page actually loads the functions SDK', () => {
  const dom = new JSDOM(fs.readFileSync('rsms-login.html', 'utf8'), { runScripts: 'outside-only' });
  const srcs = [...dom.window.document.querySelectorAll('script[src]')].map(s => s.getAttribute('src'));
  assert.ok(srcs.some(u => /firebase-functions-compat\.js/.test(u)),
    'rsms-login.html must load firebase-functions-compat.js: the PIN verifier depends on it');
});

test('PIN field Enter key handler is valid JS (no escaped quotes in the attribute)', () => {
  for (const page of ['rsms-login.html', 'index.html']) {
    const src = fs.readFileSync(page, 'utf8');
    assert.ok(!/onkeydown="[^"]*\\'/.test(src), page + ': onkeydown attribute must not contain backslash escapes');
    assert.ok(/onkeydown="if\(event\.key==='Enter'\)checkPIN\(\)"/.test(src),
      page + ': PIN field must submit on Enter via checkPIN()');
  }
});
