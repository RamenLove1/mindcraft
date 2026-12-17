import { Vec3 } from 'vec3';
import { log } from './skills.js';

// Low-level controls: the inputs of a player with a mouse and keys (aim, click, hold keys), for what no high-level
// command can do. On with the setting low_level_controls (off by default, as in Mindcraft), as commands; fine work
// (fine_work.js) uses them too. As commands they tell only what was done, not what was hit: the model checks the
// result with the other commands (blockAt, nearbyBlocks, ...), as a player looks after acting. Fine work shows the
// screen and reports what was hit and what changed.
// A click acts on the block the game would outline (selectBlock): plants and crops count, liquids do not, and the
// face and the point on it are the ones the look ray meets, as with a player's mouse.

export const LOW_LEVEL_COMMANDS = ['!aim', '!click', '!holdKeys'];
export const KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];
export const REACH = 4.5; // how far a player's click reaches in survival
export const MAX_HOLD = 10; // the longest a button can be held, in seconds: stone by hand takes 7.5

// Mineflayer's face numbers of a ray hit, as the direction out of the face
const FACES = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];

export const FACE_NAMES = ['bottom', 'top', 'north', 'south', 'west', 'east'];

const fmt = (n) => Number(n.toFixed(2));

/** The unit vector the bot looks along (Mineflayer's yaw and pitch). */
export function lookDirection(yaw, pitch) {
    return new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
}

// blocks with no collision box that the game still outlines and a click still hits: their outline boxes, roughly
const CROP_HEIGHT = { wheat: a => (a + 1) * 2 / 16, carrots: a => (a + 1) * 2 / 16, potatoes: a => (a + 1) * 2 / 16,
    beetroots: a => (a + 1) * 2 / 16 * 2, nether_wart: a => [4, 6, 8, 14][a] / 16 };
const NOT_SELECTED = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bubble_column', 'light', 'structure_void']);

function outlineBoxes(block) {
    if (NOT_SELECTED.has(block.name)) return [];
    if (block.shapes?.length) return block.shapes;
    const crop = CROP_HEIGHT[block.name];
    if (crop) return [[0, 0, 0, 1, Math.min(1, crop(Number(block.getProperties().age ?? 0))), 1]];
    if (block.name.includes('farmland')) return [[0, 0, 0, 1, 15 / 16, 1]];
    return [[0.125, 0, 0.125, 0.875, 0.8125, 0.875]]; // plants, torches, rails...: a small box at the bottom
}

// where a ray enters a box: [t, face index] or null (slab method)
function enterBox(eye, dir, box) {
    let tEnter = -Infinity, tExit = Infinity, face = -1;
    const axes = [['x', 4, 5], ['y', 0, 1], ['z', 2, 3]]; // the face hit going +axis, going -axis
    for (const [i, [a, posFace, negFace]] of axes.entries()) {
        const lo = box[i], hi = box[i + 3], o = eye[a], d = dir[a];
        if (Math.abs(d) < 1e-9) {
            if (o < lo || o > hi) return null;
            continue;
        }
        let t1 = (lo - o) / d, t2 = (hi - o) / d;
        const f = d > 0 ? posFace : negFace;
        if (t1 > t2) [t1, t2] = [t2, t1];
        if (t1 > tEnter) { tEnter = t1; face = f; }
        tExit = Math.min(tExit, t2);
        if (tEnter > tExit) return null;
    }
    return tEnter >= 0 ? [tEnter, face] : null;
}

/**
 * The block a click acts on: the first one the look ray meets within reach, as the game outlines it.
 * @returns {{block, face: number, faceVector: Vec3, intersect: Vec3, distance: number, box: number[]}|null}
 *   box is the outline in world coordinates [x0, y0, z0, x1, y1, z1].
 */
// the cells the look ray passes through within reach, in order (Amanatides and Woo), with the ray
function* cellsOnRay(bot, reach) {
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const dir = lookDirection(bot.entity.yaw, bot.entity.pitch);
    const cell = new Vec3(Math.floor(eye.x), Math.floor(eye.y), Math.floor(eye.z));
    const step = {}, tMax = {}, tDelta = {};
    for (const a of ['x', 'y', 'z']) {
        step[a] = dir[a] > 0 ? 1 : -1;
        const next = dir[a] > 0 ? cell[a] + 1 : cell[a];
        tDelta[a] = Math.abs(dir[a]) < 1e-9 ? Infinity : Math.abs(1 / dir[a]);
        tMax[a] = Math.abs(dir[a]) < 1e-9 ? Infinity : (next - eye[a]) / dir[a];
    }
    let t = 0;
    while (t <= reach) {
        yield { cell: cell.clone(), t, eye, dir };
        const a = tMax.x < tMax.y ? (tMax.x < tMax.z ? 'x' : 'z') : (tMax.y < tMax.z ? 'y' : 'z');
        t = tMax[a];
        tMax[a] += tDelta[a];
        cell[a] += step[a];
    }
}

export function selectBlock(bot, reach = REACH) {
    for (const { cell, eye, dir } of cellsOnRay(bot, reach)) {
        const block = bot.blockAt(cell);
        if (!block) return null; // not loaded
        let best = null;
        for (const b of outlineBoxes(block)) {
            const box = [cell.x + b[0], cell.y + b[1], cell.z + b[2], cell.x + b[3], cell.y + b[4], cell.z + b[5]];
            const hit = enterBox(eye, dir, box);
            if (hit && hit[0] <= reach && (!best || hit[0] < best.distance))
                best = { block, face: hit[1], faceVector: FACES[hit[1]], intersect: eye.plus(dir.scaled(hit[0])), distance: hit[0], box };
        }
        if (best) {
            // the outline is the union of the block's boxes
            const all = outlineBoxes(block);
            best.box = [cell.x + Math.min(...all.map(b => b[0])), cell.y + Math.min(...all.map(b => b[1])), cell.z + Math.min(...all.map(b => b[2])),
                cell.x + Math.max(...all.map(b => b[3])), cell.y + Math.max(...all.map(b => b[4])), cell.z + Math.max(...all.map(b => b[5]))];
            return best;
        }
    }
    return null;
}

/**
 * The first water or lava on the look line before the block a click acts on (the outline passes through liquids,
 * but an empty bucket takes the first source on the line, and a player sees it). Null if there is none.
 */
export function liquidOnLine(bot, reach = REACH) {
    const sel = selectBlock(bot, reach);
    for (const { cell, t } of cellsOnRay(bot, reach)) {
        if (sel && t >= sel.distance) return null;
        const block = bot.blockAt(cell);
        if (!block) return null;
        if (block.name === 'water' || block.name === 'lava') {
            const level = Number(block.getProperties().level ?? 0);
            return { block, source: level === 0, distance: t };
        }
    }
    return null;
}

/** "water source at (1, 2, 3), 2.1 blocks from your eyes", or ''. */
export function describeLiquid(liquid) {
    if (!liquid) return '';
    const p = liquid.block.position;
    return `${liquid.block.name} ${liquid.source ? 'source' : 'flowing (not a source)'} at (${p.x}, ${p.y}, ${p.z}), ${fmt(liquid.distance)} blocks from your eyes`;
}

/** "gold_block at (1, 2, 3), north face, 3.1 blocks from your eyes", or that nothing is in reach. */
export function describeSelection(sel) {
    if (!sel) return `nothing within reach (about ${REACH} blocks)`;
    const p = sel.block.position;
    const props = sel.block.getProperties();
    const state = Object.keys(props).length ? ' ' + Object.entries(props).map(([k, v]) => `${k}=${v}`).join(',') : '';
    return `${sel.block.name}${state} at (${p.x}, ${p.y}, ${p.z}), ${FACE_NAMES[sel.face]} face, ${fmt(sel.distance)} blocks from your eyes`;
}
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
        const distance = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0).distanceTo(agent.aim_point);
        if (distance > REACH + 0.5) {
            log(bot, `The point you aim at is ${fmt(distance)} blocks from your eyes, beyond reach (about ${REACH}). Nothing was clicked.`);
            return false;
        }
    }
    const sel = selectBlock(bot);
    const block = sel?.block;
    const hold = seconds > 0;
    let note = ''; // what a player would see of the dig: it broke, or how far it got (the cracks)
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
                // at the point aimed at, not the face's center: it decides e.g. the upper or lower half of a slab
                await bot._placeBlockWithOptions(block, sel.faceVector,
                    { delta: sel.intersect.minus(block.position), forceLook: 'ignore', swingArm: 'right' });
            }
            else {
                await bot.activateBlock(block, sel.faceVector, sel.intersect.minus(block.position));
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
                const needs = bot.digTime(block) / 1000;
                const drops = block.canHarvest?.(bot.heldItem?.type ?? null) ?? true;
                const start = Date.now();
                let broke = false;
                const timer = setTimeout(() => bot.stopDigging(), seconds * 1000);
                try {
                    // the face aimed at (Mineflayer sends it only with a look, so the look snaps to that face's
                    // center; the aim is restored after)
                    await bot.dig(block, true, sel.faceVector);
                    broke = true;
                } catch {
                    // stopped before it broke: the time ran out
                } finally {
                    clearTimeout(timer);
                    await turnToAim(agent);
                }
                note = broke
                    ? ` The block broke after ${fmt((Date.now() - start) / 1000)} s${drops ? '' : `, and dropped nothing (it needs another tool than ${item})`}.`
                    : ` The block did not break: with ${item} it takes about ${fmt(needs)} s, and the progress is lost when you let go.`;
            }
            else {
                bot.swingArm();
                if (block && !hold && bot.canDigBlock(block) && bot.digTime(block) > 0)
                    note = ` A single click does not break the block: hold the button; with ${item} it takes about ${fmt(bot.digTime(block) / 1000)} s.`;
            }
        }
    } catch (err) {
        log(bot, `The ${button} click did nothing: ${err.message}`);
        return false;
    }
    const now = held(bot);
    log(bot, `${button === 'right' ? 'Right' : 'Left'}-clicked${hold ? ` and held up to ${seconds} s` : ''}, holding ${item}` +
        (now !== item ? `; now holding ${now}.` : '.') + note);
    return true;
}
