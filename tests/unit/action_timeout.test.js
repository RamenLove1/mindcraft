import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActionManager } from '../../src/agent/action_manager.js';

// setting action_timeout_mins: a command that runs too long is stopped, and the model is told which one it was
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

function fakeAgent() {
    const bot = { output: '', interrupt_code: false, emit() {}, modes: { unPauseAll() {} } };
    const told = [];
    const agent = {
        bot, told,
        clearBotLogs() { bot.output = ''; bot.interrupt_code = false; },
        requestInterrupt() { bot.interrupt_code = true; },
        cleanKill(msg) { throw new Error('killed: ' + msg); },
        history: { add(role, message) { told.push(message); } },
    };
    agent.actions = new ActionManager(agent);
    return agent;
}

const untilInterrupted = (agent) => async () => {
    while (!agent.bot.interrupt_code) await new Promise(r => setTimeout(r, 10));
};

test('a command over its time limit is stopped, named, and the next one is not reported as timed out', async () => {
    const agent = fakeAgent();
    const res = await agent.actions.runAction('action:collectBlocks', untilInterrupted(agent), { timeout: 0.002 }); // 120 ms
    assert.equal(res.timedout, true);
    assert.equal(agent.told[0], 'The collectBlocks command took longer than 0.002 minutes and was stopped.');
    const next = await agent.actions.runAction('action:inventory', async () => {}, { timeout: -1 });
    assert.equal(next.timedout, false);
});

test('generated code keeps the old message', async () => {
    const agent = fakeAgent();
    await agent.actions.runAction('action:newAction', untilInterrupted(agent), { timeout: 0.002 });
    assert.match(agent.told[0], /^Code execution timed out after 0.002 minutes/);
});
