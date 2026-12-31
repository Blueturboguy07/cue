// Copy rule (CONTRACT §1, R25 S7), mirrored from publik's own copy guard:
// in every file that talks about publik API the strings "OpenAI API access",
// "ChatGPT credits", "credits" as a unit, and any per-token dollar figure are
// forbidden. Money is shown in dollars; "credit" (singular, meaning balance)
// is fine. The provider is always called "publik API".
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const FILES = ['src/publik.js', 'src/llm.js', 'src/store.js', 'main.js', 'renderer/renderer.js', 'renderer/index.html', 'renderer/publik-card.js'];
const FORBIDDEN = [
  /OpenAI API access/i,
  /ChatGPT credits?/i,
  /\bcredits\b/i,
  /\$\s?\d[\d.,]*\s*(?:per|\/)\s*(?:\d+[kKmM]?\s*)?(?:million\s+|thousand\s+|1[kKmM]\s+)?tokens?\b/i,
  /\bper[- ]token\b/i
];

for (const rel of FILES) {
  test(`${rel} obeys the publik API copy rule`, () => {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    for (const re of FORBIDDEN) {
      const m = re.exec(text);
      assert.equal(m, null, `${rel} contains forbidden copy: ${m && JSON.stringify(m[0])}`);
    }
  });
}

test('the provider is labelled "publik API", never "Custom" or a vendor name', () => {
  const publik = require('../src/publik-ui');
  assert.equal(publik.PROVIDER_LABEL, 'publik API');
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  // Settings opens on a tab named for publik; the brand is lowercase.
  assert.match(html, /id="s-tab-main"[^>]*>🪙 publik</);
  const { formatProviderErrorMessage } = require('../src/llm');
  const err = Object.assign(new Error('x'), { status: 404 });
  assert.match(String(formatProviderErrorMessage(err, 'publik', 'm').message), /publik API/);
  for (const [key, value] of Object.entries(publik.COPY.disclosure)) {
    assert.doesNotMatch(value, /OpenAI|ChatGPT|Anthropic|Gemini/, `disclosure.${key} names a vendor`);
  }
  // No hourly-cost figure (R25 S17): the rate and the monthly line only.
  assert.doesNotMatch(JSON.stringify(publik.COPY), /(?:per|an|\/)\s*hour/i);
  // Owner D7 (Dec 12 2026): the app names no price and no amount; it points to publik's Pricing page.
  const all = JSON.stringify(publik.COPY);
  assert.doesNotMatch(all, /50 ?%|list price|half the|\$\s?\d|a month|starts at/i, 'no price, rate, monthly figure or amount in the copy');
  assert.match(publik.COPY.cost, /publik's Pricing page/);
  assert.match(publik.COPY.disclosure.cost, /publik's Pricing page/);
  assert.equal(publik.LINKS.pricingPage, 'https://publikhq.com/pricing');
  const claimed402 = publik.describeGatewayError({ status: 402, body: { type: 'insufficient_credit', available_micros: 1240, claim_state: 'claimed' } }).message;
  assert.doesNotMatch(claimed402, /\$\s?\d/, 'the local 402 sentence names no amount');
  assert.match(html, /id="publik-pricing" class="s-action">Pricing page</);
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(renderer, /cue\.publikOpen\(publikState \? publikState\.links\.pricingPage : ''\)/);
  assert.equal((renderer.match(/<a id="ob-publik-pricing">Pricing page<\/a>/g) || []).length, 2, 'both disclosure views link the Pricing page');
  assert.match(renderer, /querySelectorAll\('#ob-publik-pricing'\)\) el\.addEventListener\('click', \(\) => cue\.publikOpen\(publikState\.links\.pricingPage\)\)/);
  assert.doesNotMatch(JSON.stringify(publik.COPY), /\$0\.05|\$0\.25|free use|first credit/i);
  assert.doesNotMatch(publik.describeGatewayError({ status: 402, body: { type: 'insufficient_credit', available_micros: 0, claim_state: 'anonymous' } }).message, /\$0\.\d|free/i);
  assert.doesNotMatch(JSON.stringify(publik.COPY.disclosure), /start right away|without an account|free balance|free starter|starts with/i);
});

test('the README names no rate and no monthly figure', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /50 ?% of|list\s+price|half the|at cost|under \$\d/i);
  assert.match(readme.replace(/\s+/g, ' '), /The AI costs money on each use\. A publik plan covers it\./);
});
