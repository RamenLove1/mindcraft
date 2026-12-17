import fs from 'fs';
import { Vec3 } from 'vec3';
import { selectAPI, createModel } from '../models/_model_map.js';
import * as lowLevel from './library/low_level.js';
import { log } from './library/skills.js';

// Fine work: a short, careful task where the exact spot and what is around it matter (placing a liquid at an exact
// spot, placing or breaking single blocks next to things that must not be harmed). The bot works like a player at
// the screen: before each action it sees the picture (crosshair in the middle, the game's outline around the block
// a click acts on) with a few lines of state, and after it, what the action hit and what changed around it.
// Its own small conversation: only the task, the notes it was given, its own steps, the state and the picture,
// and only the actions of a mouse and keys. Not the bot's command docs, conversation or memory.
// On with the profile field "fine_work" (off without it); the bot enters it with the fineWork command.

const PROMPT = `You are $NAME, a bot playing Minecraft, now in fine work: a short careful task where the exact spot and what is around it matter. You act like a player with a mouse and keys, looking at the screen.

Each turn you get the task, notes, your steps so far with what each did, your state, and the screen now. On the screen your crosshair is in the middle, and a thin dark outline marks the block you point at: a click acts on that block, on the face the crosshair is on. Look at the screen before every action. After every action, check on the screen and in its report that it did what you wanted. If something went wrong (a liquid flowing where it should not, a block in the wrong place, the crosshair on the wrong block), deal with it before going on.

Coordinates: x grows to the east, z grows to the south, y grows up. The block at (x, y, z) fills the space from x to x+1, y to y+1 and z to z+1: its center is (x+0.5, y+0.5, z+0.5), the center of its top face is (x+0.5, y+1, z+0.5), of its north face (x+0.5, y+0.5, z), of its east face (x+1, y+0.5, z+0.5). A click reaches about $REACH blocks from your eyes. To place against a face, point at that face: the new block goes into the space in front of it. A liquid from a bucket goes into the space in front of the face you point at, then flows.

Answer with at most a few short sentences of thought, then exactly one action as a JSON object:
{"action": "look", "x": 1.5, "y": 64.0, "z": 2.5}  Look at a point (decimals). You keep facing it until you look elsewhere.
{"action": "click", "button": "right", "seconds": 0}  right: place the block you hold on the face you point at, or use the item you hold there (a bucket empties or fills, flint and steel lights, an empty hand opens or presses). left: hit, or break the block you point at; hold it (seconds up to 5) long enough to break it. 0 is a single click.
{"action": "keys", "keys": "forward", "seconds": 0.2}  Hold movement keys (forward, back, left, right, jump, sneak, sprint; several with commas) for 0.05 to 2 seconds. forward is the way you face.
{"action": "hold", "item": "water_bucket"}  Take an item from your inventory into your hand ("hand" for an empty hand).
{"action": "done", "summary": "..."}  The task is done. Say what you did and what is where now.
{"action": "give_up", "summary": "..."}  The task can not be done this way. Say why, and what is where now.`;

// reflexes that move the head or body on their own: off during fine work, or the aim is lost.
// self_preservation (lava, drowning) and self_defense stay on
const PAUSED_MODES = ['unstuck', 'elbow_room', 'idle_staring', 'item_collecting', 'torch_placing', 'hunting', 'door_closing', 'cowardice'];

const fmt = (n) => Number(n.toFixed(2));
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function facing(yaw, pitch) {
    const d = lowLevel.lookDirection(yaw, pitch);
    const h = Math.abs(d.x) > Math.abs(d.z) ? (d.x > 0 ? 'east' : 'west') : (d.z > 0 ? 'south' : 'north');
    const deg = Math.round(pitch * 180 / Math.PI);
    return `facing ${h}, looking ${deg <= 0 ? `${-deg} degrees down` : `${deg} degrees up`}`;
}

function blockText(block) {
    if (!block) return 'unloaded';
    const props = block.getProperties();
    const state = Object.entries(props).map(([k, v]) => `${k}=${v}`).join(',');
    return state ? `${block.name}[${state}]` : block.name;
}

/** Parses the last JSON object in a reply into an action, or returns {error}. */
export function parseAction(text) {
    const start = text.lastIndexOf('{"action"') >= 0 ? text.lastIndexOf('{"action"') : text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) return { error: 'There was no JSON action in your answer.' };
    let a;
    try { a = JSON.parse(text.slice(start, end + 1)); }
    catch (err) { return { error: `The action was not valid JSON (${err.message}).` }; }
    const num = (v) => typeof v === 'number' ? v : Number(v);
    switch (a.action) {
        case 'look':
            if (![a.x, a.y, a.z].every(v => Number.isFinite(num(v)))) return { error: 'look needs numbers x, y and z.' };
            return { action: 'look', x: num(a.x), y: num(a.y), z: num(a.z) };
        case 'click':
            if (a.button !== 'left' && a.button !== 'right') return { error: 'click needs button "left" or "right".' };
            return { action: 'click', button: a.button, seconds: Math.min(5, Math.max(0, num(a.seconds) || 0)) };
        case 'keys': {
            const parsed = lowLevel.parseKeys(a.keys);
            if (parsed.error) return { error: parsed.error };
            return { action: 'keys', keys: parsed.keys.join(', '), seconds: Math.min(2, Math.max(0.05, num(a.seconds) || 0.05)) };
        }
        case 'hold':
            if (typeof a.item !== 'string' || !a.item.trim()) return { error: 'hold needs an item name.' };
            return { action: 'hold', item: a.item.trim() };
        case 'done': case 'give_up':
            return { action: a.action, summary: String(a.summary ?? '') };
        default:
            return { error: `Unknown action "${a.action}". Use look, click, keys, hold, done or give_up.` };
    }
}

export class FineWork {
    /**
     * @param {Agent} agent
     * @param {object} config - the profile's "fine_work": {model?, max_steps?, max_minutes?, history?}. Without a model,
     *   the bot's own model is used.
     */
    constructor(agent, config) {
        this.agent = agent;
        this.max_steps = config.max_steps ?? 40;
        this.max_minutes = config.max_minutes ?? 8;
        this.history = config.history ?? 12; // how many of its own steps the model sees, newest last
        this.model = createModel(selectAPI(config.model ?? agent.prompter.profile.model));
        this.model.usage_role = 'fine_work';
        this.sessions = 0;
        this.dir = `./bots/${agent.name}/fine_work`;
    }

    get bot() { return this.agent.bot; }

    async camera() {
        const vision = this.agent.vision_interpreter;
        if (!vision) return null;
        if (!vision.camera && !vision.camera_error) vision.startCamera();
        const camera = vision.camera;
        if (!camera || camera.error) return null;
        if (!camera.ready) {
            await new Promise(resolve => { camera.once('ready', resolve); setTimeout(resolve, 30000); });
        }
        vision.last_view_request = Date.now(); // keep it running while in use
        return camera.ready ? camera : null;
    }

    state() {
        const bot = this.bot;
        const p = bot.entity.position;
        const items = {};
        for (const item of bot.inventory.items()) items[item.name] = (items[item.name] ?? 0) + item.count;
        const inventory = Object.entries(items).map(([n, c]) => `${n} ${c}`).join(', ') || 'nothing';
        return `You stand at (${fmt(p.x)}, ${fmt(p.y)}, ${fmt(p.z)}), your eyes at y=${fmt(p.y + (bot.entity.eyeHeight ?? 1.62))}, ` +
            `${facing(bot.entity.yaw, bot.entity.pitch)}. Health ${Math.round(bot.health)}/20.\n` +
            `In your hand: ${bot.heldItem?.name ?? 'nothing'}. Inventory: ${inventory}.\n` +
            `Pointing at: ${this.pointing()}.`;
    }

    // the block a click acts on, and a liquid on the way to it
    pointing() {
        const liquid = lowLevel.describeLiquid(lowLevel.liquidOnLine(this.bot));
        return lowLevel.describeSelection(lowLevel.selectBlock(this.bot)) +
            (liquid ? `. Before it on your line of sight: ${liquid} (an empty bucket takes the first source on the line)` : '');
    }

    // the blocks around a point, to tell what an action changed
    snapshot(center, r = 3) {
        const map = new Map();
        const c = center.floored();
        for (let x = -r; x <= r; x++) for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) {
            const pos = c.offset(x, y, z);
            map.set(`${pos.x},${pos.y},${pos.z}`, blockText(this.bot.blockAt(pos)));
        }
        return map;
    }

    changes(before, after, center) {
        const out = [];
        for (const [key, was] of before) {
            const now = after.get(key);
            if (now !== was) out.push({ key, was, now, d: new Vec3(...key.split(',').map(Number)).distanceTo(center) });
        }
        out.sort((a, b) => a.d - b.d);
        if (out.length === 0) return 'No block nearby changed.';
        const shown = out.slice(0, 12).map(c => `(${c.key.replace(/,/g, ', ')}) ${c.was} -> ${c.now}`);
        return `Blocks that changed nearby: ${shown.join('; ')}${out.length > 12 ? `; and ${out.length - 12} more` : ''}.`;
    }

    // runs one action the way the low-level commands do, and returns what happened in words
    async act(a) {
        const bot = this.bot;
        const agent = this.agent;
        const quiet = async (fn) => { // the low-level functions log to the command output; here it is the report
            const kept = bot.output;
            bot.output = '';
            try { await fn(); return bot.output.trim(); }
            finally { bot.output = kept; }
        };
        if (a.action === 'look') {
            await quiet(() => lowLevel.aim(agent, a.x, a.y, a.z));
            return `Looked at (${fmt(a.x)}, ${fmt(a.y)}, ${fmt(a.z)}). Now pointing at: ${this.pointing()}.`;
        }
        if (a.action === 'keys') {
            const from = bot.entity.position.clone();
            const said = await quiet(() => lowLevel.holdKeys(agent, a.keys, a.seconds));
            await wait(300); // let the bot come to rest
            const p = bot.entity.position;
            return `${said.split('Now at')[0].trim()} Moved from (${fmt(from.x)}, ${fmt(from.y)}, ${fmt(from.z)}) to (${fmt(p.x)}, ${fmt(p.y)}, ${fmt(p.z)}).`;
        }
        if (a.action === 'hold') {
            try {
                if (a.item === 'hand') await bot.unequip('hand');
                else {
                    const item = bot.inventory.items().find(i => i.name === a.item);
                    if (!item) return `You have no ${a.item}.`;
                    await bot.equip(item, 'hand');
                }
            } catch (err) { return `Could not take ${a.item} in hand: ${err.message}`; }
            return `Now holding ${bot.heldItem?.name ?? 'nothing'}.`;
        }
        // click: what it hit, what it said, and what changed around it
        const sel = lowLevel.selectBlock(bot);
        const hit = this.pointing();
        const center = sel ? sel.block.position : bot.entity.position.offset(0, 1.62, 0);
        const before = this.snapshot(center);
        const holding = bot.heldItem?.name ?? 'nothing';
        const said = await quiet(() => lowLevel.click(agent, a.button, a.seconds));
        await wait(1500); // liquids spread one block a second or so (lava every 1.5 s): show the first of it
        const after = this.snapshot(center);
        return `${a.button === 'right' ? 'Right' : 'Left'}-clicked${a.seconds > 0 ? ` (held ${a.seconds} s)` : ''} holding ${holding}, pointing at ${hit}. ` +
            `${said} ${this.changes(before, after, center)}`.replace(/\s+/g, ' ').trim();
    }

    async picture(step) {
        const camera = await this.camera();
        if (!camera) return null;
        try {
            const sel = lowLevel.selectBlock(this.bot);
            await camera.render(0.85, { crosshair: true, outline: sel?.box });
            await wait(400); // the view meshes changed chunks in a worker: render again once it has
            const buf = await camera.render(0.85, { crosshair: true, outline: lowLevel.selectBlock(this.bot)?.box });
            fs.mkdirSync(this.dir, { recursive: true });
            fs.writeFileSync(`${this.dir}/${this.sessions}_${String(step).padStart(2, '0')}.jpg`, buf);
            return buf;
        } catch (err) {
            console.warn('[fine] could not render:', err.message);
            return null;
        }
    }

    /**
     * Runs one fine-work session to the end. Returns the report for the bot's conversation.
     * @param {string} task - what to do, with coordinates where known.
     * @param {string} done_when - when the task is done.
     * @param {string} notes - facts that help (where water or lava is, ...).
     */
    async run(task, done_when, notes) {
        const bot = this.bot;
        this.sessions++;
        const t0 = Date.now();
        const steps = [];
        let end = null;
        const system = PROMPT.replaceAll('$NAME', this.agent.name).replaceAll('$REACH', String(lowLevel.REACH));
        console.log(`[fine] session ${this.sessions} start: ${task} | done when: ${done_when}`);
        for (const mode of PAUSED_MODES) bot.modes?.pause?.(mode);
        try {
            for (let step = 1; step <= this.max_steps; step++) {
                if (bot.interrupt_code) { end = { how: 'interrupted', summary: 'Stopped from outside.' }; break; }
                if (Date.now() - t0 > this.max_minutes * 60000) { end = { how: 'time', summary: `${this.max_minutes} minutes passed.` }; break; }
                const shown = steps.slice(-this.history);
                const text = `TASK: ${task}\nDONE WHEN: ${done_when}\n` + (notes ? `NOTES: ${notes}\n` : '') +
                    `\nYOUR STEPS SO FAR (${steps.length} of at most ${this.max_steps}${shown.length < steps.length ? `, the last ${shown.length}` : ''}):\n` +
                    (shown.length ? shown.map(s => `${s.n}. ${s.action}\n   -> ${s.result}`).join('\n') : 'none yet') +
                    `\n\nNOW:\n${this.state()}`;
                const image = await this.picture(step);
                const content = [{ type: 'text', text: text + (image ? '\nThe screen now:' : '\n(The screen is not available: work from the text.)') }];
                if (image) content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } });
                let reply;
                try {
                    reply = await this.model.sendChat([{ role: 'system', content: system }, { role: 'user', content }]);
                } catch (err) {
                    console.warn(`[fine] step ${step}: the model call failed: ${err.message}`);
                    end = { how: 'error', summary: `The model call failed: ${err.message}` };
                    break;
                }
                const a = parseAction(reply);
                const shortReply = reply.replace(/\s+/g, ' ').trim();
                if (a.error) {
                    steps.push({ n: step, action: shortReply.slice(-200), result: a.error });
                    console.log(`[fine] step ${step}: unreadable (${a.error})`);
                    continue;
                }
                if (a.action === 'done' || a.action === 'give_up') {
                    end = { how: a.action === 'done' ? 'done' : 'gave up', summary: a.summary };
                    console.log(`[fine] step ${step}: ${a.action}: ${a.summary}`);
                    break;
                }
                const { action, ...params } = a;
                const label = `${action} ${JSON.stringify(params)}`;
                const result = await this.act(a);
                steps.push({ n: step, action: label, result });
                console.log(`[fine] step ${step}: ${label} -> ${result}`);
            }
            if (!end) end = { how: 'step limit', summary: `${this.max_steps} steps used.` };
        } finally {
            for (const mode of PAUSED_MODES) bot.modes?.unpause?.(mode);
        }
        const secs = Math.round((Date.now() - t0) / 1000);
        console.log(`[fine] session ${this.sessions} end (${end.how}) after ${steps.length} actions, ${secs} s`);
        const last = steps.slice(-3).map(s => `${s.n}. ${s.action} -> ${s.result}`).join('\n');
        log(bot, `Fine work ended (${end.how}) after ${steps.length} actions in ${secs} s: ${end.summary}` +
            (last ? `\nIts last actions:\n${last}` : '') + `\nNow: ${this.state()}`);
        return end.how;
    }
}
