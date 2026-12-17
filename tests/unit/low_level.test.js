import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { setSettings } from '../../src/agent/settings.js';
import { getCommandDocs, buildCommand } from '../../src/agent/commands/index.js';
import { useVersion } from '../../src/utils/mcdata.js';
import { parseKeys, aim, click, holdKeys, selectBlock, describeSelection, liquidOnLine, describeLiquid, FACE_NAMES, LOW_LEVEL_COMMANDS } from '../../src/agent/library/low_level.js';
import { parseAction, FineWork } from '../../src/agent/fine_work.js';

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

test('the params are checked: seconds within 0 to 10', () => {
    assert.equal(buildCommand('!click', { button: 'right', seconds: 0 }).error, undefined);
    assert.equal(buildCommand('!click', { button: 'left', seconds: 9 }).error, undefined); // stone by hand needs 7.5
    assert.match(buildCommand('!click', { button: 'right', seconds: 12 }).error, /must be in \[0, 10\]/);
    assert.deepEqual(buildCommand('!aim', { x: 1.5, y: 64, z: -2.25 }).args, [1.5, 64, -2.25]);
});

// a bot in a small world that records what it is asked to do. blocks: {"x,y,z": {name, shapes?, props?}}
const STONE = { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]] };
function fakeAgent({ item = 'cobblestone', blocks = { '0,63,0': STONE }, at = new Vec3(0.5, 64, 2.5) } = {}) {
    const calls = [];
    const blockAt = (pos) => {
        const b = blocks[`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`] ?? { name: 'air', shapes: [] };
        return { ...b, shapes: b.shapes ?? [], position: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)), getProperties: () => b.props ?? {} };
    };
    const bot = {
        output: '',
        interrupt_code: false,
        heldItem: item ? { name: item } : null,
        registry: { blocksByName: { cobblestone: {}, stone: {}, water: {} } },
        entity: { position: at, eyeHeight: 1.62, yaw: 0, pitch: 0 },
        blockAt,
        // as Mineflayer: yaw 0 looks north (-z), pitch up is positive
        lookAt: async (point) => {
            calls.push(['lookAt', point.x, point.y, point.z]);
            const d = point.minus(bot.entity.position.offset(0, 1.62, 0));
            bot.entity.yaw = Math.atan2(-d.x, -d.z);
            bot.entity.pitch = Math.atan2(d.y, Math.sqrt(d.x * d.x + d.z * d.z));
        },
        entityAtCursor: () => null,
        _placeBlockWithOptions: async (ref, face, options) => {
            calls.push(['place', ref.position.toString(), face.toString(), options.delta.toString(), options.forceLook]);
        },
        activateItem: () => { calls.push(['activateItem']); },
        deactivateItem: () => { calls.push(['deactivateItem']); },
        activateBlock: async (ref, face) => { calls.push(['activateBlock', face.toString()]); },
        canDigBlock: () => true,
        digTime: () => 1000,
        dig: async (block, forceLook, face) => { calls.push(['dig', block.position.toString(), face.toString()]); },
        stopDigging: () => {},
        swingArm: () => { calls.push(['swingArm']); },
        setControlState: (key, on) => { calls.push(['control', key, on]); },
    };
    return { agent: { bot }, calls };
}

test('a right click with a block places it at the exact point aimed at, after turning to the aim again', async () => {
    const { agent, calls } = fakeAgent();
    await aim(agent, 0.25, 64, 0.75);
    calls.length = 0;
    await click(agent, 'right', 0);
    assert.deepEqual(calls[0], ['lookAt', 0.25, 64, 0.75]);
    const place = calls.find(c => c[0] === 'place');
    assert.equal(place[1], '(0, 63, 0)');
    assert.equal(place[2], '(0, 1, 0)');
    const delta = place[3].slice(1, -1).split(',').map(Number); // the point on the block, not the face's center
    assert.ok(Math.abs(delta[0] - 0.25) < 1e-6 && Math.abs(delta[1] - 1) < 1e-6 && Math.abs(delta[2] - 0.75) < 1e-6);
    assert.equal(place[4], 'ignore');
    assert.match(agent.bot.output, /Right-clicked, holding cobblestone\./);
    assert.doesNotMatch(agent.bot.output, /stone at|63/); // as a command, what was hit is not told
});

test('a right click with a bucket uses it; with flint and steel it is used on the block', async () => {
    let { agent, calls } = fakeAgent({ item: 'lava_bucket' });
    await aim(agent, 0.5, 64, 0.5);
    await click(agent, 'right', 0);
    assert.ok(calls.some(c => c[0] === 'activateItem'));
    ({ agent, calls } = fakeAgent({ item: 'flint_and_steel' }));
    await aim(agent, 0.5, 64, 0.5);
    await click(agent, 'right', 0);
    assert.deepEqual(calls.find(c => c[0] === 'activateBlock'), ['activateBlock', '(0, 1, 0)']);
});

test('a held left click digs the face aimed at; a single one only swings at a block that takes time to break', async () => {
    let { agent, calls } = fakeAgent({ item: 'stone_pickaxe', blocks: { '0,64,0': STONE }, at: new Vec3(0.5, 64, 2.5) });
    await aim(agent, 0.5, 64.5, 1); // the south face of the block in front, at eye level
    await click(agent, 'left', 1.5);
    assert.deepEqual(calls.find(c => c[0] === 'dig'), ['dig', '(0, 64, 0)', '(0, 0, 1)']);
    ({ agent, calls } = fakeAgent({ item: 'stone_pickaxe' }));
    await aim(agent, 0.5, 64, 0.5);
    await click(agent, 'left', 0);
    assert.ok(calls.some(c => c[0] === 'swingArm') && !calls.some(c => c[0] === 'dig'));
});

test('the block a click acts on is the one the game outlines: crops yes, liquids no, and the face the ray meets', async () => {
    const wheat = { name: 'wheat', shapes: [], props: { age: 7 } };
    const farmland = { name: 'farmland', shapes: [[0, 0, 0, 1, 15 / 16, 1]], props: { moisture: 7 } };
    let { agent } = fakeAgent({ blocks: { '0,63,0': farmland, '0,64,0': wheat } });
    await aim(agent, 0.5, 64.5, 0.5);
    let sel = selectBlock(agent.bot);
    assert.equal(sel.block.name, 'wheat');
    assert.match(describeSelection(sel), /^wheat age=7 at \(0, 64, 0\), (south|top) face/);
    ({ agent } = fakeAgent({ blocks: { '0,63,0': farmland, '0,64,0': { name: 'water', shapes: [] } } }));
    await aim(agent, 0.5, 63.9, 0.5);
    sel = selectBlock(agent.bot);
    assert.equal(sel.block.name, 'farmland'); // through the water
    assert.equal(FACE_NAMES[sel.face], 'top');
    ({ agent } = fakeAgent({ blocks: { '0,64,-6': STONE } }));
    await aim(agent, 0.5, 64.5, -6);
    assert.equal(selectBlock(agent.bot), null); // 8 blocks away: beyond reach
    assert.match(describeSelection(null), /nothing within reach/);
});

test('holdKeys presses the keys for the time and lets them go', async () => {
    const { agent, calls } = fakeAgent();
    await holdKeys(agent, 'forward, jump', 0.05);
    const controls = calls.filter(c => c[0] === 'control');
    assert.deepEqual(controls, [['control', 'forward', true], ['control', 'jump', true], ['control', 'forward', false], ['control', 'jump', false]]);
    assert.match(agent.bot.output, /Held forward, jump for 0.05 s\. Now at \(0.5, 64, 2.5\)\./);
});

test('a click at a point beyond reach does nothing and says how far it is', async () => {
    const { agent, calls } = fakeAgent();
    await aim(agent, 0.5, 64, 12.5);
    calls.length = 0;
    await click(agent, 'right', 0);
    assert.ok(!calls.some(c => c[0] === 'place'));
    assert.match(agent.bot.output, /beyond reach/);
});

test('with newAction left out, no description mentions it, and other words are left alone', () => {
    setSettings({ low_level_controls: false });
    const docs = getCommandDocs({ blocked_actions: ['!newAction', ...LOW_LEVEL_COMMANDS] });
    assert.doesNotMatch(docs, /newAction/);
    assert.match(docs, /\nfillBlocks: Fill a box between two corners with one block type, or clear it with "air"\.\n/);
    assert.match(docs, /\nuseOn: Use \(right click\) the given tool/);
});

test('fine work reads one action from the reply, and says what is wrong with a bad one', () => {
    assert.deepEqual(parseAction('The lava pool is in front.\n{"action": "look", "x": 1.5, "y": "64", "z": -2}'), { action: 'look', x: 1.5, y: 64, z: -2 });
    assert.deepEqual(parseAction('{"action": "click", "button": "right", "seconds": 15}'), { action: 'click', button: 'right', seconds: 10 });
    assert.deepEqual(parseAction('{"action": "keys", "keys": "Forward", "seconds": 0.01}'), { action: 'keys', keys: 'forward', seconds: 0.05 });
    assert.deepEqual(parseAction('{"action": "done", "summary": "obsidian at (1, 2, 3)"}'), { action: 'done', summary: 'obsidian at (1, 2, 3)' });
    assert.match(parseAction('I will look down.').error, /no JSON action/);
    assert.match(parseAction('{"action": "fly"}').error, /Unknown action "fly"/);
    assert.match(parseAction('{"action": "click", "button": "middle"}').error, /left" or "right/);
    assert.match(parseAction('{"action": "look", "x": 1}').error, /numbers x, y and z/);
});

test('fine work reports the blocks an action changed, nearest first', () => {
    const before = new Map([['0,64,0', 'air'], ['1,64,0', 'water[level=0]'], ['5,64,0', 'stone']]);
    const after = new Map([['0,64,0', 'lava[level=0]'], ['1,64,0', 'water[level=0]'], ['5,64,0', 'cobblestone']]);
    const text = FineWork.prototype.changes(before, after, new Vec3(0, 64, 0));
    assert.equal(text, 'Blocks that changed nearby: (0, 64, 0) air -> lava[level=0]; (5, 64, 0) stone -> cobblestone.');
    assert.equal(FineWork.prototype.changes(before, before, new Vec3(0, 64, 0)), 'No block nearby changed.');
});

test('with fine work, the docs offer fineWork and its note on the limits, and not the low-level controls', () => {
    setSettings({ low_level_controls: true });
    const docs = getCommandDocs({ blocked_actions: [...LOW_LEVEL_COMMANDS], fine_work: {} });
    assert.match(docs, /\nfineWork: Do a short careful task in fine work/);
    assert.match(docs, /use fineWork: you then see the screen/);
    assert.doesNotMatch(docs, /Low-level control/);
    assert.deepEqual(buildCommand('!fineWork', { task: 'put lava at (1, 2, 3)', done_when: 'lava there' }).args, ['put lava at (1, 2, 3)', 'lava there', '']);
});

test('fine work tells the first liquid on the line of sight, which the outline passes through', async () => {
    const { agent } = fakeAgent({ blocks: { '0,63,0': STONE, '0,64,0': { name: 'water', shapes: [], props: { level: 0 } } } });
    await aim(agent, 0.5, 64, 0.5);
    assert.equal(selectBlock(agent.bot).block.name, 'stone');
    const liquid = liquidOnLine(agent.bot);
    assert.ok(liquid.source && liquid.block.name === 'water');
    assert.match(describeLiquid(liquid), /^water source at \(0, 64, 0\)/);
    const dry = fakeAgent();
    await aim(dry.agent, 0.5, 64, 0.5);
    assert.equal(liquidOnLine(dry.agent.bot), null);
});

test('a dig that runs out of time says the block did not break and how long it takes; one that breaks says so', async () => {
    let { agent } = fakeAgent({ item: 'nothing' });
    agent.bot.heldItem = null;
    agent.bot.digTime = () => 7500;
    agent.bot.dig = () => new Promise((resolve, reject) => { agent.bot.stopDigging = () => reject(new Error('stopped')); });
    await aim(agent, 0.5, 64, 0.5);
    await click(agent, 'left', 0.05);
    assert.match(agent.bot.output, /The block did not break: with nothing it takes about 7.5 s, and the progress is lost when you let go\./);
    ({ agent } = fakeAgent({ item: 'stone_pickaxe' }));
    await aim(agent, 0.5, 64, 0.5);
    await click(agent, 'left', 2);
    assert.match(agent.bot.output, /The block broke after [\d.]+ s\./);
    ({ agent } = fakeAgent({ item: 'stone_pickaxe' }));
    await aim(agent, 0.5, 64, 0.5);
    await click(agent, 'left', 0);
    assert.match(agent.bot.output, /A single click does not break the block: hold the button; with stone_pickaxe it takes about 1 s\./);
});

test('fine work reports what a click changed in the inventory', async () => {
    const { inventoryChange } = await import('../../src/agent/fine_work.js');
    assert.equal(inventoryChange({ bucket: 16 }, { bucket: 15, water_bucket: 1 }), 'Inventory: bucket -1, water_bucket +1.');
    assert.equal(inventoryChange({ bucket: 2 }, { bucket: 2 }), 'Inventory unchanged.');
});

test('fine work keeps each action\'s intent and a plan the model can change', async () => {
    const { parseStep } = await import('../../src/agent/fine_work.js');
    assert.deepEqual(parseStep('Lava first.\n{"action": "hold", "item": "bucket", "intent": "step 1: get lava", "plan": "1. get lava 2. place it"}'),
        { action: 'hold', item: 'bucket', intent: 'step 1: get lava', plan: '1. get lava 2. place it' });
    assert.deepEqual(parseStep('{"action": "look", "x": 1, "y": 2, "z": 3}'), { action: 'look', x: 1, y: 2, z: 3, intent: '(no intent given)' });
    assert.match(parseStep('{"action": "fly", "intent": "x"}').error, /Unknown action/);
});
