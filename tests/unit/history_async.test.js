import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'fs';
import { setSettings } from '../../src/agent/settings.js';
import { History } from '../../src/agent/history.js';

// profile "memory_summary_async": the bot does not wait for its memory summary
const name = 'unit_test_history_async';
after(() => rmSync(`./bots/${name}`, { recursive: true, force: true }));

const console_log = console.log;
console.log = () => {};
after(() => { console.log = console_log; });

function historyWithPendingSummary(profile) {
    setSettings({ max_messages: 8 });
    let release;
    const pending = new Promise(r => { release = r; });
    const asked = [];
    const agent = {
        name,
        prompter: { profile, promptMemSaving: async (turns) => { asked.push(turns); await pending; return 'the summary'; } },
        self_prompter: { state: 0, isStopped: () => true },
    };
    return { history: new History(agent), release: () => release(), asked };
}

test('without the flag, the oldest turns are taken out before the summary, and adding waits for it', async () => {
    const { history, release, asked } = historyWithPendingSummary({});
    for (let i = 0; i < 7; i++) await history.add('someone', 'turn ' + i);
    let added = false;
    const adding = history.add('someone', 'turn 7').then(() => { added = true; });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(added, false, 'add waits for the summary');
    assert.equal(asked.length, 1);
    release();
    await adding;
    assert.equal(history.memory, 'the summary');
    assert.equal(history.turns.length, 2);
});

test('with the flag, adding does not wait, the history grows meanwhile, and then exactly the summarized turns go', async () => {
    const { history, release, asked } = historyWithPendingSummary({ memory_summary_async: true });
    for (let i = 0; i < 8; i++) await history.add('someone', 'turn ' + i);
    assert.equal(asked.length, 1, 'the summary was asked for');
    const chunk = asked[0].map(t => t.content);
    assert.deepEqual(chunk, ['someone: turn 0', 'someone: turn 1', 'someone: turn 2', 'someone: turn 3',
        'someone: turn 4', 'someone: turn 5']);
    for (let i = 8; i < 12; i++) await history.add('someone', 'turn ' + i);
    assert.equal(history.turns.length, 12, 'nothing is taken out before the summary is in');
    assert.equal(asked.length, 1, 'one summary at a time');
    release();
    await history.background_compaction;
    await new Promise(r => setTimeout(r, 0));
    assert.equal(history.memory, 'the summary');
    assert.deepEqual(history.turns.map(t => t.content), ['someone: turn 6', 'someone: turn 7', 'someone: turn 8',
        'someone: turn 9', 'someone: turn 10', 'someone: turn 11']);
});
