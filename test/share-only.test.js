const test = require('node:test');
const assert = require('node:assert');
const ui = require('../src/publik-ui');
const card = require('../renderer/publik-card');

// With a plan the app says the share of the plan. It never says an amount.
const plan = (over = {}, w = {}) => ({
  available: true, connected: true, claimState: 'claimed', starterMicros: 0, balanceMicros: 3_120_000,
  wallet: { claimState: 'claimed', planId: 'basic', weekUsedMicros: 1_200_000, weekBudgetMicros: 4_620_000, ...w },
  ...over
});
const everywhere = (p) => {
  const view = { ...p, line: ui.balanceLine(p), settingsCta: ui.settingsCta(p) };
  return [view.line, ui.starterLine(p), ui.footLabel(p), card.cardView(view, 'publik').status];
};

test('plan: every place shows the share and no dollar amount', () => {
  const said = everywhere(plan());
  said.forEach((s) => assert.match(s, /26% of your plan used/));
  said.forEach((s) => assert.doesNotMatch(s, /\$|extra credit/));
});

test('plan with bought credit: says so without an amount', () => {
  everywhere(plan({}, { packRemainingMicros: 2_000_000 })).forEach((s) => assert.match(s, /26% of your plan used, and you have extra credit/));
});

test('plan without a share: words, no number', () => {
  everywhere(plan({}, { weekBudgetMicros: 0 })).forEach((s) => assert.match(s, /Your publik plan is active/));
  everywhere(plan({}, { weekBudgetMicros: 0 })).forEach((s) => assert.doesNotMatch(s, /[$%0-9]/));
});

test('plan almost used up: a warning without an amount', () => {
  const v = card.cardView(plan({ balanceMicros: 100_000 }), 'publik');
  assert.equal(v.warn, true);
  assert.equal(v.status, 'Your publik plan is almost used up.');
});

test('plan used up: no place says "almost", and the plan offer promises no free trial', () => {
  const used = plan({ balanceMicros: 0 }, { weekUsedMicros: 4_620_000 });
  assert.equal(card.cardView(used, 'publik').status, 'Your publik plan is used up.');
  assert.match(ui.planOfferText(used), /publik plan/);
  assert.doesNotMatch(ui.planOfferText(used), /free trial|pick a plan|\$/);
  assert.match(ui.planOfferText(plan({}, { planId: 'none', weekBudgetMicros: 0 })), /7-day free trial/);
});

test('the balance is not known yet: no "$0.00"', () => {
  assert.equal(ui.footLabel({ connected: true, balanceMicros: null, wallet: null }), 'connected');
});

test('no plan: the balance stays in dollars', () => {
  const said = everywhere(plan({}, { planId: 'none', weekBudgetMicros: 0 }));
  said.forEach((s) => assert.match(s, /\$3\.12/));
  assert.equal(said[2], 'balance $3.12');
});
