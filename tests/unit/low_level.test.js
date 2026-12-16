import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { setSettings } from '../../src/agent/settings.js';
import { getCommandDocs, buildCommand } from '../../src/agent/commands/index.js';
import { useVersion } from '../../src/utils/mcdata.js';
import { parseKeys, aim, click, holdKeys, LOW_LEVEL_COMMANDS } from '../../src/agent/library/low_level.js';

useVersion('1.21.1');
after(() => setSettings({}));

test('keys are read from a list, in any case and separator, and unknown ones are refused', () => {
    assert.deepEqual(parseKeys('Forward, jump').keys, ['forward', 'jump']);
    assert.deepEqual(parseKeys('sneak+back').keys, ['sneak', 'back']);
    assert.match(parseKeys('forward, fly').error, /Unknown key "fly"/);
    assert.match(parseKeys('').error, /none given/);
});

test('the command docs have the low-level controls and the note on what the other commands can not do only when on', () => {
    setSettings({ low_level_controls: true });
    let docs = getCommandDocs({ blocked_actions: [] });
    assert.match(docs, /\naim: Low-level control/);
    assert.match(docs, /\nclick: Low-level control/);
    assert.match(docs, /\nholdKeys: Low-level control/);
    assert.match(docs, /You can act only through these commands/);
    setSettings({ low_level_controls: false });
    docs = getCommandDocs({ blocked_actions: LOW_LEVEL_COMMANDS }); // agent.js blocks them when off
    assert.doesNotMatch(docs, /Low-level control/);
    assert.doesNotMatch(docs, /You can act only through these commands/);
});

test('the params are checked: seconds within 0 to 5', () => {
    assert.equal(buildCommand('!click', { button: 'right', seconds: 0 }).error, undefined);
    assert.match(buildCommand('!click', { button: 'right', seconds: 9 }).error, /must be in \[0, 5\]/);
    assert.deepEqual(buildCommand('!aim', { x: 1.5, y: 64, z: -2.25 }).args, [1.5, 64, -2.25]);
});

// a bot that records what it is asked to do
function fakeAgent({ item = 'cobblestone', block = { position: new Vec3(0, 63, 0), face: 1, intersect: new Vec3(0.5, 64, 0.5), name: 'stone' } } = {}) {
    const calls = [];
    const bot = {
        output: '',
        interrupt_code: false,
        heldItem: item ? { name: item } : null,
        registry: { blocksByName: { cobblestone: {}, stone: {}, water: {} } },
        entity: { position: new Vec3(0, 64, 2) },
        lookAt: async (point) => { calls.push(['lookAt', point.x, point.y, point.z]); },
        blockAtCursor: () => block,
        entityAtCursor: () => null,
        placeBlock: async (ref, face) => { calls.push(['placeBlock', ref.position.toString(), face.toString()]); },
        activateItem: () => { calls.push(['activateItem']); },
        deactivateItem: () => { calls.push(['deactivateItem']); },
        activateBlock: async (ref, face) => { calls.push(['activateBlock', face.toString()]); },
        canDigBlock: () => true,
        digTime: () => 1000,
        dig: async () => { calls.push(['dig']); },
        stopDigging: () => {},
        swingArm: () => { calls.push(['swingArm']); },
        setControlState: (key, on) => { calls.push(['control', key, on]); },
    };
    return { agent: { bot }, calls };
}

test('a right click with a block places it on the face aimed at, after turning to the aim again', async () => {
    const { agent, calls } = fakeAgent();
    await aim(agent, 0.5, 64, 0.5);
    calls.length = 0;
    await click(agent, 'right', 0);
    assert.deepEqual(calls[0], ['lookAt', 0.5, 64, 0.5]);
    assert.deepEqual(calls[1], ['placeBlock', '(0, 63, 0)', '(0, 1, 0)']);
    assert.match(agent.bot.output, /Right-clicked, holding cobblestone\./);
    assert.doesNotMatch(agent.bot.output, /stone at|63/); // what was hit is not told
});

test('a right click with a bucket uses it; with flint and steel it is used on the block', async () => {
    let { agent, calls } = fakeAgent({ item: 'lava_bucket' });
    await click(agent, 'right', 0);
    assert.ok(calls.some(c => c[0] === 'activateItem'));
    ({ agent, calls } = fakeAgent({ item: 'flint_and_steel' }));
    await click(agent, 'right', 0);
    assert.deepEqual(calls.find(c => c[0] === 'activateBlock'), ['activateBlock', '(0, 1, 0)']);
});

test('a held left click digs; a single one only swings at a block that takes time to break', async () => {
    let { agent, calls } = fakeAgent({ item: 'stone_pickaxe' });
    await click(agent, 'left', 1.5);
    assert.ok(calls.some(c => c[0] === 'dig'));
    ({ agent, calls } = fakeAgent({ item: 'stone_pickaxe' }));
    await click(agent, 'left', 0);
    assert.ok(calls.some(c => c[0] === 'swingArm') && !calls.some(c => c[0] === 'dig'));
});

test('holdKeys presses the keys for the time and lets them go', async () => {
    const { agent, calls } = fakeAgent();
    await holdKeys(agent, 'forward, jump', 0.05);
    const controls = calls.filter(c => c[0] === 'control');
    assert.deepEqual(controls, [['control', 'forward', true], ['control', 'jump', true], ['control', 'forward', false], ['control', 'jump', false]]);
    assert.match(agent.bot.output, /Held forward, jump for 0.05 s\. Now at \(0, 64, 2\)\./);
});

test('a click at a point beyond reach does nothing and says how far it is', async () => {
    const { agent, calls } = fakeAgent();
    await aim(agent, 0.5, 64, 12.5);
    calls.length = 0;
    await click(agent, 'right', 0);
    assert.ok(!calls.some(c => c[0] === 'placeBlock'));
    assert.match(agent.bot.output, /beyond reach/);
});

test('with newAction left out, no description mentions it, and other words are left alone', () => {
    setSettings({ low_level_controls: false });
    const docs = getCommandDocs({ blocked_actions: ['!newAction', ...LOW_LEVEL_COMMANDS] });
    assert.doesNotMatch(docs, /newAction/);
    assert.match(docs, /\nfillBlocks: Fill a box between two corners with one block type, or clear it with "air"\.\n/);
    assert.match(docs, /\nuseOn: Use \(right click\) the given tool/);
});
