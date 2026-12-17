import process from 'node:process';
import { appendFileSync } from 'fs';
import { getKey } from '../utils/keys.js';
import * as lowLevel from './library/low_level.js';

// The fast hand of fine work (fine_work.js): it brings the crosshair onto a target the fine-work model names, by
// eye, and then makes the input it asked for. Each turn a choice-only model (Gemini Decision, Google's Decisions API)
// looks at the screen and answers two questions in one call of about a second: is the crosshair on the target, and
// where on the screen is the target. The code turns the view that way (10 degrees, 5 once the target is passed),
// makes the final input when the crosshair is on it, and hands back if the target is not on the screen.
// The model only says what it sees; what to do about it is code (measurement 12: asked for the next input of a
// whole instruction, it clicked before aiming, while it told where the target was right).
// On with "fast_hand" inside the profile's "fine_work" (off without it).
// The free tier may use what is sent: only the game's picture and the target's description go out.

const URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';

export const DIRECTIONS = ['on it', 'left', 'right', 'up', 'down', 'up-left', 'up-right', 'down-left', 'down-right', 'not on screen'];
// what to do once the crosshair is on the target
export const FINAL_INPUTS = ['right click once', 'left click once', 'left hold until change', 'right hold until change', 'none'];

const fmt = (n) => Number(n.toFixed(2));
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const DEG = Math.PI / 180;

function logUsage(model, usage, ms) {
    const path = process.env.USAGE_LOG;
    if (!path || !usage) return;
    const line = { t: new Date().toISOString(), api: 'gemini', model, served_model: model, prompt: usage.total_input_tokens ?? 0,
        cached: usage.total_cached_tokens ?? 0, completion: usage.total_output_tokens ?? 0, reasoning: 0, ms, role: 'fast_hand' };
    try { appendFileSync(path, JSON.stringify(line) + '\n'); } catch (e) { console.warn('usage log failed:', e.message); }
}

export class FastHand {
    /**
     * @param {FineWork} fine - the fine work it serves (its bot, camera, reports).
     * @param {object} config - {model?: 'gemini-decision-1', max_steps?: 15, key_env?: 'GEMINI_API_KEY'}
     */
    constructor(fine, config) {
        this.fine = fine;
        this.model = config.model ?? 'gemini-decision-1';
        this.max_steps = config.max_steps ?? 15;
        this.key_name = config.key_env ?? 'GEMINI_API_KEY';
        this.runs = 0;
    }

    get bot() { return this.fine.bot; }

    /** Asks where the target is on the screen. Returns {on, direction, confidence, ms}. */
    async see(target, image) {
        const input = [{ type: 'text', text: 'A Minecraft screen. The white cross in the middle is the crosshair; a thin dark outline marks the block it points at.\n' +
            `TARGET: ${target}\n` }];
        if (image) input.push({ type: 'image', data: image.toString('base64'), mime_type: 'image/jpeg', resolution: 'low' });
        const body = JSON.stringify({ model: this.model, input, questions: {
            on_target: { type: 'noul', instructions: 'Is the crosshair on the target?' },
            direction: { type: 'choice', instructions: 'Where on the screen is the target, seen from the crosshair?',
                criteria: Object.fromEntries(DIRECTIONS.map(d => [d, d === 'not on screen' ? 'The target is not anywhere on the screen.' : ''])) },
        } });
        for (let attempt = 1; attempt <= 2; attempt++) {
            const t0 = Date.now();
            const res = await fetch(URL, { method: 'POST', body,
                headers: { 'x-goog-api-key': getKey(this.key_name), 'Content-Type': 'application/json' } });
            const ms = Date.now() - t0;
            const json = await res.json().catch(() => ({}));
            if (res.status === 429 && attempt === 1) { // over the per-minute limit: wait as told, once
                const secs = Number(res.headers.get('retry-after') ?? 20);
                console.log(`[fast] rate limited, waiting ${secs} s`);
                await wait(Math.min(60, secs) * 1000);
                continue;
            }
            if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(json.error ?? json).slice(0, 200)}`);
            logUsage(this.model, json.usage, ms);
            const a = json.answers ?? {};
            if (a.on_target?.noul === undefined || !a.direction?.choice)
                throw new Error('no answer' + (json.prompt_feedback ? `: ${JSON.stringify(json.prompt_feedback)}` : ''));
            return { on: a.on_target.noul, direction: a.direction.choice, confidence: a.direction.confidence, ms };
        }
        throw new Error('rate limited twice');
    }

    // keep the low-level aim on the new view, so a click does not turn back to an old point: the point the view meets,
    // or one within reach along it (a click checks that the aim point is within reach)
    keepView() {
        const sel = lowLevel.selectBlock(this.bot);
        const eye = this.bot.entity.position.offset(0, this.bot.entity.eyeHeight ?? 1.62, 0);
        this.fine.agent.aim_point = sel ? sel.intersect : eye.plus(lowLevel.lookDirection(this.bot.entity.yaw, this.bot.entity.pitch).scaled(4));
    }

    async turn(dyaw, dpitch) {
        const { yaw, pitch } = this.bot.entity;
        // Mineflayer: a larger yaw turns left, a larger pitch looks up
        await this.bot.look(yaw + dyaw * DEG, Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + dpitch * DEG)), true);
        await this.bot.waitForTicks?.(2);
        this.keepView();
    }

    async final(input) {
        const bot = this.bot;
        const agent = this.fine.agent;
        this.keepView();
        if (input === 'none') return 'The crosshair is on the target.';
        if (input === 'right hold until change')
            return await this.fine.reportClick('right', async () => {
                const was = () => `${bot.heldItem?.name}:${bot.heldItem?.count}:${bot.food}:${bot.health}`;
                const before = was();
                bot.activateItem();
                const end = Date.now() + 5000;
                while (Date.now() < end && was() === before) await wait(100);
                bot.deactivateItem();
                return 'Held the right button until something changed (at most 5 s).';
            });
        const button = input.startsWith('left') ? 'left' : 'right';
        const seconds = input === 'left hold until change' ? lowLevel.MAX_HOLD : 0; // the dig ends when the block breaks
        return await this.fine.reportClick(button, () => this.fine.quiet(() => lowLevel.click(agent, button, seconds)), seconds);
    }

    /**
     * Brings the crosshair onto the target and makes the final input. Returns the report for the fine-work model.
     * @param {string} target - what to put the crosshair on, as seen on the screen.
     * @param {string} then - one of FINAL_INPUTS.
     */
    async run(target, then) {
        const run = ++this.runs;
        const step_size = { yaw: 10, pitch: 10 };
        const last_sign = { yaw: 0, pitch: 0 };
        const turns = [];
        let ended = null;
        console.log(`[fast] start: aim at "${target}", then ${then}`);
        for (let step = 1; step <= this.max_steps && !ended; step++) {
            if (this.bot.interrupt_code) { ended = 'stopped from outside'; break; }
            const image = await this.fine.picture(`fast${run}_${String(step).padStart(2, '0')}`);
            if (!image) { ended = 'no screen'; break; }
            let seen;
            try { seen = await this.see(target, image); }
            catch (err) { ended = `the fast model failed (${err.message})`; break; }
            console.log(`[fast] step ${step}: on ${fmt(seen.on)}, ${seen.direction} (${fmt(seen.confidence)}, ${seen.ms} ms)`);
            if (seen.on >= 0.5 || seen.direction === 'on it') {
                const result = await this.final(then);
                console.log(`[fast] on target after ${turns.length} turns -> ${result}`);
                return `The fast hand put the crosshair on "${target}" after ${turns.length} turns (pointing at ${this.fine.pointing()}), then: ${result}`;
            }
            if (seen.direction === 'not on screen') { ended = 'the target is not on the screen'; break; }
            // turn toward it; a turn past it (the side flips) halves the step to 5 degrees
            const want = { yaw: seen.direction.includes('left') ? 1 : seen.direction.includes('right') ? -1 : 0,
                pitch: seen.direction.includes('up') ? 1 : seen.direction.includes('down') ? -1 : 0 };
            for (const axis of ['yaw', 'pitch']) {
                if (want[axis] && last_sign[axis] && want[axis] !== last_sign[axis]) step_size[axis] = 5;
                if (want[axis]) last_sign[axis] = want[axis];
            }
            await this.turn(want.yaw * step_size.yaw, want.pitch * step_size.pitch);
            turns.push(seen.direction);
        }
        ended ??= `${this.max_steps} looks without getting on the target`;
        console.log(`[fast] end: ${ended} after ${turns.length} turns`);
        return `The fast hand stopped: ${ended}, after ${turns.length} turns (${turns.join(', ') || 'none'}). Nothing was clicked. Now pointing at: ${this.fine.pointing()}.`;
    }
}
