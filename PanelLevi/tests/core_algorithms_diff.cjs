// Compare portable C++ against the ORIGINAL JS files, not a rewritten oracle.
// No npm packages, Minecraft runtime, or generated golden output required.
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const assert = require('node:assert/strict');
const [exe, root] = process.argv.slice(2);
const core = fs.readFileSync(path.join(root, 'PanelBP/scripts/core.js'), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/\bexport /g, '');
const events = fs.readFileSync(path.join(root, 'PanelBP/scripts/events.js'), 'utf8');
const readNum = events.slice(events.indexOf('function readNum('), events.indexOf('// ───────────────────────── STORAGE'));
const loot = events.slice(events.indexOf('export function parseLoot('), events.indexOf('// Structure syntax:')).replace('export ', '');
const context = vm.createContext({
  world: {getDimension: id => ({id})}, system: {}, MC: {}, module: {exports: {}},
});
vm.runInContext(core + '\n' + readNum + '\n' + loot + `
module.exports = {num,list,dimKeyOf,makeBox,parseBox,boxText,boxVolume,inBox,
boxInside,boxDistance,fillText,idMatcher,parseDuration,formatTicks,parseEnchants,
PFDCUT_PAIRS,parsePfdcut,parseLoot,DIM_KEYS,DIM_LABELS};`, context);
const js = context.module.exports;
if (process.argv.includes('--baseline')) {
  const run = spawnSync(exe, [], {encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  const base=JSON.parse(run.stdout), b=js.makeBox(0,0,0,1,1,1);
  const expected={
    numHex:js.num('0x10',37),listSemicolon:js.list('a;b'),
    parseBoxFloor:js.parseBox('-0.1 0 0, 0 0 0').box.x1,
    flat:!!js.parseBox('1 2 3 4',true).box,
    fill:js.fillText('{NAME}\\n{unknown}',{name:'Alex'}),
    matcher:js.idMatcher('fire;cactus')('minecraft:fire'),
    durationRound:js.parseDuration('0.075'),durationInvalid:js.parseDuration('bad'),
    format:js.formatTicks(1),distance:js.boxDistance(b,2,2,2),
  };
  let mismatches=0;
  for(const key of Object.keys(expected)) {
    if(JSON.stringify(base[key])!==JSON.stringify(expected[key])) {
      mismatches++;
      console.log(`BASE mismatch ${key}: C++=${JSON.stringify(base[key])} JS=${JSON.stringify(expected[key])}`);
    }
  }
  assert.equal(mismatches,10,'expected to reproduce all ten known legacy mismatches');
  console.log(`BASE: ${mismatches}/10 legacy Core.cpp probes differ from actual JS; head equivalents verified by main suite`);
  process.exit(0);
}
let checks = 0;
function check(op, args, expected) {
  const run = spawnSync(exe, [op, ...args.map(String)], {encoding: 'utf8'});
  assert.equal(run.status, 0, `${op} crashed: ${run.stderr}`);
  let actual;
  try { actual = JSON.parse(run.stdout); } catch (e) { throw new Error(`${op} bad JSON: ${run.stdout}`); }
  const want = JSON.parse(JSON.stringify(expected)); // VM prototypes/NaN/Infinity.
  try { equal(actual, want); }
  catch (e) { throw new Error(`${op}(${JSON.stringify(args)})\nC++: ${JSON.stringify(actual)}\nJS:  ${JSON.stringify(want)}\n${e.message}`); }
  checks++;
}
function equal(a,b,key='') {
  if (typeof a === 'number' && typeof b === 'number') {
    assert.ok(a===b || (key==='distance' && Math.abs(a-b) <= Math.max(1, Math.abs(b))*2e-15), `${a} != ${b}`);
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
    for (const k of Object.keys(a)) equal(a[k],b[k],k);
  } else assert.deepEqual(a,b);
}
function simple(op, fn, inputs) { for (const input of inputs) check(op, [input], fn(input)); }
check('constants', [], {keys:js.DIM_KEYS,labels:js.DIM_LABELS});
check('pairs', [], js.PFDCUT_PAIRS);
const spaces = ['', ' ', '\t\r\n', '\u00a0', '\ufeff', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\u0085', '\u180e'];
simple('trim', s => s.trim(), spaces.flatMap(s => [s, s+'x'+s, s+'a b'+s]));
const numbers = ['', ' ', '.5x', '-.9', '+12.5ms', '12e2tail', '12e+', '0x10', '0b10', '0o77',
  'Infinity', '-Infinity', 'NaN', '1e309', '1e-9999', '1e9999', '0e9999', '-0',
  '1_000', '0012', '1,5', '\u00a0+42.3xyz', '2.2250738585072014e-308', '5e-324', '9'.repeat(400)];
for (const s of numbers) check('num', [s,37], js.num(s,37));
simple('list', js.list, ['', 'a,b;c', ',;; ;', '  fire ;cactus,, *_leaves ', '\u00a0a\u00a0; б']);
simple('dim', js.dimKeyOf, ['', 'minecraft:the_end', 'xMinecraft:nether', 'prefixminecraft:nether', 'minecraft:minecraft:end']);
const boxes = ['', 'x', '1 2 3', '1 2 3,4 5 6', '4,3;2 -1 -2 -3',
  '-0.1 -1.9 2.9,0 1 3', '1 2 3 4', 'a1b2c3d4e5f6', '1e2 3 4 5 6', '.5 .6 .7 .8 .9 .0',
  '1,2,3,4,5,6,7', '9'.repeat(400)+' 0 0 0 0 0'];
for (const s of boxes) for (const flat of [false,true]) check('box',[s,flat],js.parseBox(s,flat));
function geometry(v) {
  const b = js.makeBox(...v.slice(0,6)), o = js.makeBox(...v.slice(6,12)), p = v.slice(12);
  check('geometry',v,{box:b,text:js.boxText(b),volume:js.boxVolume(b),in:js.inBox(b,...p),inside:js.boxInside(b,o),distance:js.boxDistance(b,...p)});
}
geometry([0,0,0,1,1,1, -1,-1,-1,2,2,2, 2,2,2]); // +1 upper-bound shell.
geometry([-2,-3,-4,0,0,0, 0,0,0,0,0,0, -3,-4,-5]); // inner/outer order.
geometry([1e-7,1e-6,1e20,1e-7,1e-6,1e21, 0,0,0,0,0,0, 0,0,0]);
for (const n of [1000000000000000100,9007199254740992,1.2345678901234567e19,1.2345678901234567e-7,1.2345678901234567e-6]) {
  geometry([n,n,n,n,n,n, 0,0,0,0,0,0, 0,0,0]);
}
const vars = {name:'Alex', n:'42', 'n_1':'$&', empty:'', 'UPPER':'not normalized', literal:'{name}\\n'};
for (const text of ['{NAME}: {n}\\n{Unknown}', '{{name}} {n_1} {empty} {UPPER}', '{bad-name} {literal}', '\\\\n\\n', 'Русский {name}']) {
  check('fill',[text,...Object.entries(vars).flat()],js.fillText(text,vars));
}
const patterns = ['', 'fire,cactus;*_leaves', 'minecraft:*stone', '*a+b', '*[a](b)?^$.|\\c', '*', 'foo*bar', 'mineCRAFT:FOO', '*a*', 'foo*'];
const ids = ['fire', 'minecraft:fire', 'minecraft:oak_leaves', 'minecraft:REDSTONE', 'a+b', 'xaaab',
  '[a](b)?^$.|\\c', 'fooXXbar', 'MINECRAFT:FOO', 'minecraft:foo', 'xa\nz', 'foo\n', 'foo\r', 'foo\r\n', '\u2028', 'foo\u2028'];
for (const p of patterns) for (const id of ids) check('match',[p,id],js.idMatcher(p)(id));
simple('duration',js.parseDuration,['','0','0s','00.00','0.025','0.024999999999999998','1.1m','2H',' 1 d ','1\nm','1\u00a0m','1\u2028s','1\u0085s','-1','+1','.5','1.','1e2','5 ms','1  m x','0x10','9'.repeat(400)]);
simple('format',js.formatTicks,[-100,-0,0,0.1,1,19,20,20.1,1199,1200,71999,72000,72001,144000,1e20,NaN,Infinity,-Infinity]);
const enchants = ['', 'none','CLEAR','Remove','none,sharpness 2','sharpness', 'sharpness 0', 'sharpness 99999999999999999999999',
  'minecraft:sharpness:5; fire aspect 2, unbreaking 3', 'fire\taspect', 'FIRE_ASPECT 2', 'bad-name 1', 'sharpness -1',
  'sharpness 2.5', 'sharpness 2 extra', ':sharpness:5', 'sharpness:', 'minecraft:', 'minecraft',
  'minecraft::sharpness:2', '123 2', ' \u00a0sharpness\u00a0 5 ', 'sharpness 0000', ',,;;', 'sharpness 4;sharpness 3'];
simple('enchants',js.parseEnchants,enchants);
const pfdcuts = ['', '1 2 3', '-0.5 1.9 3, 4 5 6 END', '1 2 3 minecraft:nether',
  '1 2 3 friend', '1 2', '1 2 3 4', '1 2 3 4 5 6 overworld', '1 2 3 other', '1 2 3 NETHER', '9'.repeat(400)+' 0 0'];
for (const text of pfdcuts) {
  const p = js.parsePfdcut(text,{id:'custom:dimension'});
  if (p.dim) p.dim = p.dim.id;
  check('pfdcut',[text,'custom:dimension'],p);
}
const loots = ['', '; ;', 'minecraft:diamond', '432,4', 'stone,9-2,101,-1,3.9,4.9', 'stone,0,0,0,0,-1',
  'stone,,,,,', 'stone,1,0x10,0b10,0o10,1e2', 'stone,1,+.5,2.,6.9,2147483648', ',1', 'stone,1,2,3,4,5,6',
  'stone,-1', 'stone,1.5', 'stone,1- 4', 'stone,1\u00a0-\u00a04', 'stone,1,12oops', 'stone,1,Infinity',
  'stone,1,NaN', 'stone,1,-0x1', 'stone,'+'9'.repeat(400), 'stone,1,9e999', 'a,1; b,3-4,50; broken,z; 432,2,,1.5',
  'stone,1,0x20000000000001', 'stone,1,0x'+'f'.repeat(400), 'stone,01-04,2e1,3e1,4e0,5e0'];
simple('loot',js.parseLoot,loots);
let seed = 0x70616e65;
function rnd(n) { seed = (Math.imul(seed,1664525)+1013904223)>>>0; return seed%n; }
for (let i=0;i<100;i++) {
  const v=Array.from({length:15},()=>rnd(1000)/10-50);
  geometry(v);
  const duration = `${rnd(10000)}.${rnd(1000)}${['','s','m','h','d','ms'][rnd(6)]}`;
  check('duration',[duration],js.parseDuration(duration));
  const ticks=rnd(10000000)-5000;
  check('format',[ticks],js.formatTicks(ticks));
  const loot = `item${i},${rnd(90)}-${rnd(90)},${rnd(200)-30},${rnd(200)-30},${rnd(100)}.5,${rnd(30000)}.9`;
  check('loot',[loot],js.parseLoot(loot));
  const ench = `${['minecraft:sharpness','fire aspect','bad-name','unbreaking'][rnd(4)]} ${rnd(400)}`;
  check('enchants',[ench],js.parseEnchants(ench));
}
console.log(`PASS: ${checks} comparisons against actual core.js/events.js (including 100 seeded geometry/loot/duration/enchant cases)`);
