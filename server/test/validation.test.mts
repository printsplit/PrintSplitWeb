import assert from 'node:assert/strict';
import { validateAlignmentHoles } from '../src/api/validation';

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log('ok  -', name); }
  catch (e) { failed++; console.error('FAIL -', name); console.error(e); }
}

const ok = (v: unknown) => assert.equal(validateAlignmentHoles(v), null);
const bad = (v: unknown, re: RegExp) => {
  const err = validateAlignmentHoles(v);
  assert.ok(err, `expected rejection for ${JSON.stringify(v)}`);
  assert.match(err!, re);
};
const base = { enabled: true, diameter: 1.8, depth: 3, spacing: 'normal', adaptivePlacement: false };

test('defaults (1.8 / 3) pass for every spacing', () => {
  for (const spacing of ['sparse', 'normal', 'dense']) ok({ ...base, spacing });
});
test('adaptive placement with defaults passes', () => ok({ ...base, spacing: 'dense', adaptivePlacement: true }));
test('omitted spacing and adaptivePlacement pass (worker defaults them)', () => ok({ enabled: true, diameter: 1.8, depth: 3 }));
test('range endpoints pass', () => {
  ok({ ...base, diameter: 1, depth: 1 });
  ok({ ...base, diameter: 5, depth: 10 });
});
test('omitted alignmentHoles passes', () => { ok(undefined); ok(null); });
test('disabled alignmentHoles passes, even with stale/out-of-range fields', () => {
  ok({ enabled: false, diameter: 1.8, depth: 3, spacing: 'normal', adaptivePlacement: false });
  ok({ enabled: false, diameter: 99, depth: 'x', spacing: 'bogus' });
});
test('diameter above max rejected', () => bad({ ...base, diameter: 8 }, /diameter/));
test('diameter 0 / negative / below min rejected', () => {
  bad({ ...base, diameter: 0 }, /diameter/);
  bad({ ...base, diameter: -2 }, /diameter/);
  bad({ ...base, diameter: 0.5 }, /diameter/);
});
test('depth out of range rejected', () => {
  bad({ ...base, depth: 0 }, /depth/);
  bad({ ...base, depth: 11 }, /depth/);
});
test('NaN / Infinity / string / missing numbers rejected', () => {
  bad({ ...base, diameter: NaN }, /diameter/);
  bad({ ...base, diameter: Infinity }, /diameter/);
  bad({ ...base, diameter: '1.8' }, /diameter/);
  bad({ ...base, depth: NaN }, /depth/);
  bad({ ...base, depth: '3' }, /depth/);
  bad({ enabled: true, spacing: 'normal' }, /diameter/);
});
test('bad spacing rejected', () => {
  bad({ ...base, spacing: 'ultra' }, /spacing/);
  bad({ ...base, spacing: 3 }, /spacing/);
});
test('non-boolean enabled / adaptivePlacement rejected', () => {
  bad({ ...base, enabled: 'true' }, /enabled/);
  bad({ diameter: 1.8, depth: 3 }, /enabled/);
  bad({ ...base, adaptivePlacement: 'yes' }, /adaptivePlacement/);
});
test('non-object alignmentHoles rejected', () => {
  bad(true, /object/);
  bad('holes', /object/);
  bad([], /object/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
