import { Vec3 } from 'vec3';
import { log } from './skills.js';

// Low-level controls: the inputs of a player with a mouse and keys (aim, click, hold keys), for what no high-level
// command can do. On with the setting low_level_controls (off by default, as in Mindcraft). They tell only what
// was done, not what was hit: the model checks the result with the other commands (blockAt, nearbyBlocks, ...),
// as a player looks after acting.

export const LOW_LEVEL_COMMANDS = ['!aim', '!click', '!holdKeys'];
export const KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];
export const REACH = 4.5; // how far a player's click reaches in survival

// Mineflayer's face numbers of a ray hit, as the direction out of the face
const FACES = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];

const fmt = (n) => Number(n.toFixed(2));
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const held = (bot) => bot.heldItem?.name ?? 'nothing';

async function waitFor(bot, seconds) {
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end && !bot.interrupt_code)
        await wait(Math.min(50, end - Date.now()));
}

// the aim is kept on the agent: other commands and modes (idle_staring) turn the head, so click and holdKeys
// turn to it again first. A player keeps aiming at a point while moving, so it is a point, not a direction
async function turnToAim(agent) {
    if (!agent.aim_point) return;
    await agent.bot.lookAt(agent.aim_point, true);
    await agent.bot.waitForTicks?.(2); // the look has reached the server before the click (as skills.js does)
}

export async function aim(agent, x, y, z) {
    agent.aim_point = new Vec3(x, y, z);
    await turnToAim(agent);
    log(agent.bot, `Aiming at (${fmt(x)}, ${fmt(y)}, ${fmt(z)}).`);
    return true;
}

/** Parses "forward, jump" into a list of control names, or returns {error}. */
export function parseKeys(text) {
    const keys = String(text ?? '').split(/[\s,+]+/).map(key => key.trim().toLowerCase()).filter(key => key);
    const unknown = keys.filter(key => !KEYS.includes(key));
    if (keys.length === 0 || unknown.length > 0)
        return { error: `Unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map(k => `"${k}"`).join(', ') || '(none given)'}. Keys: ${KEYS.join(', ')}.` };
    return { keys: [...new Set(keys)] };
}

export async function holdKeys(agent, text, seconds) {
    const bot = agent.bot;
    const parsed = parseKeys(text);
    if (parsed.error) {
        log(bot, parsed.error);
        return false;
    }
    await turnToAim(agent);
    for (const key of parsed.keys) bot.setControlState(key, true);
    try {
        await waitFor(bot, seconds);
    } finally {
        for (const key of parsed.keys) bot.setControlState(key, false);
    }
    const p = bot.entity.position;
    log(bot, `Held ${parsed.keys.join(', ')} for ${seconds} s. Now at (${fmt(p.x)}, ${fmt(p.y)}, ${fmt(p.z)}).`);
    return true;
}

// a block item is placed by a right click on a block face; other items are used on it
function isBlockItem(bot, name) {
    return !!bot.registry.blocksByName[name] && !name.endsWith('bucket');
}

export async function click(agent, button, seconds) {
    const bot = agent.bot;
    if (button !== 'left' && button !== 'right') {
        log(bot, `button must be "left" or "right", not "${button}".`);
        return false;
    }
    await turnToAim(agent);
    const item = held(bot);
    // how far the aim is from the eyes is the player's own business, not what is hit: a click beyond reach does nothing
    if (agent.aim_point) {
        const distance = bot.entity.position.offset(0, 1.62, 0).distanceTo(agent.aim_point);
        if (distance > REACH + 0.5) {
            log(bot, `The point you aim at is ${fmt(distance)} blocks from your eyes, beyond reach (about ${REACH}). Nothing was clicked.`);
            return false;
        }
    }
    const block = bot.blockAtCursor(REACH);
    const hold = seconds > 0;
    try {
        if (button === 'right') {
            // as a player's right click: a bucket, or holding down (eat, draw a bow), uses the item; a block item is
            // placed on the face aimed at; anything else is used on that block (flint and steel, a door, a chest)
            if (!block || hold || item.endsWith('bucket')) {
                bot.activateItem();
                if (hold) {
                    await waitFor(bot, seconds);
                    bot.deactivateItem();
                }
                else await wait(250);
            }
            else if (isBlockItem(bot, item)) {
                await bot.placeBlock(block, FACES[block.face]);
            }
            else {
                await bot.activateBlock(block, FACES[block.face], block.intersect.minus(block.position));
                await wait(250);
            }
        }
        else {
            // as a player's left click: hit an entity in reach, or dig the block aimed at for as long as it is held
            const entity = bot.entityAtCursor(3);
            if (entity) {
                await bot.attack(entity);
            }
            else if (block && bot.canDigBlock(block) && (hold || bot.digTime(block) === 0)) {
                const timer = setTimeout(() => bot.stopDigging(), seconds * 1000);
                try {
                    await bot.dig(block, 'ignore', 'raycast');
                } catch {
                    // stopped before it broke: the time ran out
                } finally {
                    clearTimeout(timer);
                }
            }
            else {
                bot.swingArm();
            }
        }
    } catch (err) {
        log(bot, `The ${button} click did nothing: ${err.message}`);
        return false;
    }
    const now = held(bot);
    log(bot, `${button === 'right' ? 'Right' : 'Left'}-clicked${hold ? ` and held for ${seconds} s` : ''}, holding ${item}` +
        (now !== item ? `; now holding ${now}.` : '.'));
    return true;
}
