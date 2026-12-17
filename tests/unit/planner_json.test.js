import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJson } from '../../src/agent/planner.js';

// replies of the planner (gpt-6-luna, high) that stopped in a key it never wrote, 2026-12-17
const BROKEN = [
 "{\"log\":\"Andy is healthy and has a stone pickaxe, but has no wood or crafting table; it is standing on stone at y=201 above a lukewarm ocean, so avoiding a dangerous fall is important. Start by securing wood and crafting the early wooden items while staying on safe ground.\",\"decision\":\"new_subgoal\",\"subgoal\":\"Safely obtain at least 2 logs and craft a crafting table and wooden pickaxe.\",\"done_when\":\"Inventory contains at least 2 logs’ worth of wood, a crafting table, and a wooden pickaxe.\",\"tip\":\"Stay on solid blocks and do not jump or descend from the high platform into the ocean; look for a safe route to trees. Andy already has a stone pickaxe, so keep it for the later mining steps.\",\"interrupt\":false,\"plan\":\"1. Secure wood, crafting table, and wooden pickaxe without risking a lethal fall. 2. Obtain cobblestone and ensure a stone pickaxe is available (already have one). 3. Gather iron ore, smelt iron, and craft an iron pickaxe. 4. Mine a diamond if safely possible. Prioritize food and shelter if hunger, health, or night makes them necessary; current health and hunger are full and it is afternoon.\",\"}",
 "{\"log\":\"Andy is healthy but stranded at y=201 in a lukewarm ocean, with only a bucket and stone pickaxe; prioritize safely finding wood without risking a fall.\",\"decision\":\"new_subgoal\",\"subgoal\":\"Safely find and collect wood, then craft a crafting table and wooden pickaxe.\",\"done_when\":\"Inventory contains at least 1 crafting table and 1 wooden pickaxe, with some wood remaining if possible.\",\"tip\":\"Stay on solid blocks and avoid falling from this high position. Look for nearby trees or land before committing to a route; the stone pickaxe is already available for later steps.\",\"interrupt\":false,\"plan\":\"Progress in order while keeping survival first: (1) find wood safely; craft a crafting table and wooden pickaxe, (2) obtain cobblestone and a stone pickaxe if needed, (3) secure food and shelter when danger or night calls for it, (4) obtain and smelt iron, craft an iron pickaxe, (5) mine a diamond. Andy starts at y=201 in lukewarm ocean with a bucket and stone pickaxe, at full health/hunger; avoid dangerous drops.\",\"\"}",
 "{\"log\":\"Andy is healthy, well-fed, and has a stone pickaxe, but no wood or crafting table; it is daytime, so start by securing wood and the early crafting milestones.\",\"decision\":\"new_subgoal\",\"subgoal\":\"Find trees and gather wood, then craft a crafting table and wooden pickaxe while staying safe.\",\"done_when\":\"Inventory contains a crafting table and a wooden pickaxe.\",\"tip\":\"Use the existing cobblestone/stone platform as a safe footing; if no trees are nearby, travel toward land and gather food or shelter if survival requires it.\",\"interrupt\":false,\"plan\":\"Progress in order: wood → crafting table → wooden pickaxe → cobblestone → stone pickaxe → smelt iron → iron pickaxe → diamond. Existing inventory already has a stone pickaxe, but first secure the missing wood/table/wooden-pickaxe milestones. Staying alive takes priority; seek land, food, and shelter as needed. Current location is around (2039.6, 201, 2007.5) in lukewarm ocean, daytime; nearby are cobblestone, stone, farmland/wheat, and obsidian.\",\"}"
];

test('a planner reply that ends in a key it never wrote is read without that key', () => {
    for (const text of BROKEN) {
        const out = parseJson(text);
        assert.ok(out, text.slice(-60));
        assert.equal(out.decision, 'new_subgoal');
        assert.ok(out.plan.length > 0 && out.subgoal.length > 0);
    }
});

test('other broken JSON is still not read, and a fenced reply is', () => {
    assert.equal(parseJson('{"decision": "continue", "log": }'), null);
    assert.equal(parseJson('no json here'), null);
    assert.deepEqual(parseJson('```json\n{"decision": "continue", "log": "ok"}\n```'), { decision: 'continue', log: 'ok' });
});
