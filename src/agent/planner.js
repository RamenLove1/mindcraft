import { getCommand, getCommandDocs, buildCommand } from './commands/index.js';
import { selectAPI, createModel } from '../models/_model_map.js';
import { CACHE_BREAK } from '../models/gpt.js';
import settings from './settings.js';
import { mkdirSync, writeFileSync } from 'fs';

// The planner: a second model above the one that plays (the executor). Turned on by a "planner" entry in the
// profile; without it nothing here runs and the agent works as before.
//
// It takes the overall goal, breaks it into subgoals and gives the executor one at a time by running !goal on it,
// the way a player or ADMIN would, so the executor is told with its next prompt ("PLANNER ran the command ...").
// It keeps a plan and advice the executor sees in its prompt ($PLAN), notes, and a log of its own calls.
//
// It is called when:
//   - the overall goal is given (on spawn, or again by ADMIN through the MindServer)
//   - the executor stops working on its subgoal (it ran endGoal, or self-prompting gave up after replies without
//     a command)
//   - the executor's history is full: it then also writes the executor's memory, in place of Mindcraft's own
//     summary (History.summarizeMemories)
// One call at a time, in the order asked. Its own log summary and the pruning of its notes run on the side and
// never hold up a call.

export const PLANNER_SOURCE = 'PLANNER';
// printed when the planner declares the overall goal complete; scripts/run_experiment.py watches for it
export const GOAL_COMPLETE_MARKER = 'Planner declared the overall goal complete.';

const EXECUTOR_GOAL_REFUSED = 'Your planner gives you your goals, so you cannot set one yourself. Keep working on ' +
    'your current goal, and use endGoal when it is done or cannot be done.';

const FIXED_PROMPT = `You are the planner for $NAME, an AI bot playing Minecraft. You do not act in the game yourself. Another model, the executor, controls $NAME: it works on one goal at a time, which you give it, by using the commands documented below. It sees your plan and advice in its prompt, and it uses endGoal when it thinks its goal is done or cannot be done.

Your job:
- Work out how to reach the overall goal, break it into a few large subgoals, and give the executor one subgoal at a time. The executor is capable: on its own it carries out long chains of steps (gathering, crafting, mining, smelting, finding its way) and keeps at it for many minutes, so a subgoal should be a whole stage of the work, not a single step. For scale: going from nothing to an iron pickaxe (wood, a crafting table, wooden and stone tools, iron ore, a furnace, smelting) is one subgoal, not six. Give a smaller subgoal only for a part the executor has failed at. Give each subgoal a condition that shows it is done (for example, items in the inventory).
- Keep a plan: the remaining subgoals in order, and the facts and advice the executor needs (recipes, amounts, where things are, what has not worked). Rewrite it whenever it turns out to be wrong.
- Each time you are called, judge from the bot's status, its inventory and the executor's recent conversation how things are going. Keep the current subgoal, replace it (when it is done, wrong, or not working), or declare the overall goal complete. Declare it complete only when the bot's status or inventory shows that it has been reached.
- You are told how many times you have checked the current subgoal since you gave it. If it has made no clear progress over two or three of your checks, do not just continue it: replace it with the part that is stuck, broken into concrete steps (where to go, which blocks to place or break, in what order), or try another approach.
- Keep notes of facts you will need later (coordinates of places and resources, amounts, what failed and why). You see your notes and your recent log every time you are called.

You are called when the overall goal is given to you (or given again), when the executor stops working on its subgoal, and when the executor's conversation gets long: then you also summarize its oldest part into the executor's memory, while it keeps working.

The executor's commands:
$COMMAND_DOCS

Respond with only one JSON object, with these fields:
- "log": one or two sentences for your own log: what you saw, what you decided, and why.
- "decision": "continue" (keep the current subgoal; if the executor has stopped, it is given the same subgoal again), "new_subgoal" (give the executor a new subgoal, replacing the current one), or "goal_complete" (the overall goal has been reached).
- "subgoal": with "new_subgoal": the subgoal, in one short sentence.
- "done_when": with "new_subgoal": the condition that shows it is done.
- "tip": optional, with "new_subgoal": the most important advice for it, in one or two short sentences.
- "interrupt": with "new_subgoal": true to stop what the executor is doing right now, false to let its current command finish first.
- "plan": optional: the new plan and advice, replacing the old one, at most $PLAN_MAX characters. Leave it out to keep the plan as it is.
- "add_notes": optional: a list of new notes, each a short string.
- "executor_memory": only when you are asked to summarize: the executor's new memory.`;

const SUMMARY_TASK = `Also update the executor's memory: compact its old memory and the older part of its conversation (above) into a new memory, and put it in "executor_memory". The executor reads it as its own memory, so write it as the bot's own memory, in the first person ("I ..."), without mentioning the planner or the executor. Prioritize preserving important facts for its goal and its world. Do not record stats, inventory, or docs, and do not repeat your plan and advice (the executor sees them separately). Only save important transient information. At most $MAX_MEMORY_CHARS characters, so be concise.`;

const LOG_SUMMARY_PROMPT = `You are the planner for $NAME, an AI bot playing Minecraft. You keep a log of your own decisions. Compact your old memory and the oldest entries of your log below into a new memory. Keep what you need for planning: what was tried, what worked and what failed, and why. At most $MAX_MEMORY_CHARS characters. Respond with only the memory text.`;

const NOTES_PRUNE_PROMPT = `You are the planner for $NAME, an AI bot playing Minecraft. You keep notes of facts you need for planning. There are now $COUNT notes, more than $MAX. Choose the $PRUNE notes that will be least useful from now on, to delete. Respond with only a JSON object: {"delete": [the ids of the notes to delete]}.`;

function cut(text, max) {
    text = String(text ?? '').trim();
    return text.length > max ? text.slice(0, max) + `...(cut at ${max} characters)` : text;
}

function formatTurns(turns) {
    return turns.map(t => {
        if (t.role === 'assistant') return `Executor: ${t.content}`;
        if (t.role === 'system') return `System: ${t.content}`;
        return `User: ${t.content}`;
    }).join('\n');
}

// the first JSON object in a reply, with or without a code fence around it. A reply that ends in a key it never
// wrote ({..., "plan": "...","} or ,""}) is read without that key: the model sometimes stops there with every
// field it needed already written (seen 3 times in 6 calls on 2026-12-17)
export function parseJson(text) {
    if (typeof text !== 'string') return null;
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const body = text.slice(start, end + 1);
    for (const candidate of [body, body.replace(/,\s*"{1,2}\s*}$/, '}')]) {
        try {
            const value = JSON.parse(candidate);
            return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        } catch {
            // try the next
        }
    }
    return null;
}

export class Planner {
    constructor(agent, config) {
        this.agent = agent;
        this.config = config;
        // two clients of the same model, so the usage log tells the planner's own calls from the work on the side
        this.model = createModel(selectAPI(config.model));
        this.model.usage_role = 'planner';
        this.side_model = createModel(selectAPI(config.model));
        this.side_model.usage_role = 'planner-side';
        this.plan_max_chars = config.plan_max_chars ?? 3000;
        this.log_max = config.log_max ?? 30;
        this.notes_max = config.notes_max ?? 100;
        this.notes_prune = config.notes_prune ?? 25;
        this.memory_max_chars = agent.history.max_memory_chars;

        this.goal = null;          // the overall goal
        this.plan = '';            // plan and advice, shown to the executor
        this.subgoal = null;       // the goal the executor is working on, as given to it
        this.subgoal_id = 0;       // counts every change of subgoal, so events about an old one can be dropped
        this.subgoal_given_at = 0; // the planner call that gave the current subgoal
        this.subgoal_checks = 0;   // planner calls about it since then
        this.subgoal_prompts = 0;  // the executor's prompt count when it was given
        this.done = false;         // declared the overall goal complete
        this.log = [];             // its own log, one entry per call: {n, text}
        this.memory = '';          // summary of the log entries taken out of it
        this.notes = [];           // {id, text}
        this.next_note_id = 1;
        this.calls = 0;

        this.queue = Promise.resolve();
        this.issuing = 0;          // > 0 while it runs a command on the executor
        this.log_summary = null;   // the log summary running on the side
        this.notes_pruning = null; // the pruning of the notes running on the side

        agent.self_prompter.on_stopped = (reason) => this.onExecutorStopped(reason);
    }

    // ---- what the executor sees ----

    // $PLAN in the executor's prompt. Empty until there is a goal
    planSection() {
        if (!this.goal) return '';
        return 'Plan and advice from your planner (it gives you one goal at a time: work on your current goal, and ' +
            'use endGoal when it is done or cannot be done):\n' +
            `Overall goal: ${this.goal}\n` +
            `${this.plan || '(no plan yet)'}\n`;
    }

    executorGoalRefused() {
        return EXECUTOR_GOAL_REFUSED;
    }

    // ---- events ----

    setGoal(goal, source) {
        this.goal = goal;
        this.done = false;
        console.log(`[planner] overall goal from ${source}: ${goal}`);
        const event = source === 'init'
            ? 'The overall goal has been given to you. The executor has no subgoal yet.'
            : `The overall goal has been given to you again (by ${source}).`;
        this.enqueue({ kind: 'goal', text: event });
        return 'The goal was given to the planner.';
    }

    onExecutorStopped(reason) {
        if (this.issuing > 0 || this.done || this.subgoal === null) return;
        console.log(`[planner] the executor stopped working on its subgoal (${reason})`);
        const text = reason === 'no_command'
            ? 'The executor stopped working on its subgoal: it replied three times in a row without a command.'
            : 'The executor stopped working on its subgoal: it used endGoal (it thinks the subgoal is done, or cannot be done).';
        this.enqueue({ kind: 'executor_stopped', text, subgoal_id: this.subgoal_id });
    }

    // called by History in place of the summary by the executor's own model. Returns the new memory, or null
    async summarizeExecutor(chunk) {
        return this.enqueue({ kind: 'summary', text: "The executor's conversation is long: its older part will be " +
            'taken out of its context.', chunk });
    }

    enqueue(event) {
        const run = () => this.call(event);
        const result = this.queue.then(run, run);
        this.queue = result.catch(() => {});
        return result;
    }

    // ---- one call ----

    async call(event) {
        if (event.subgoal_id !== undefined && event.subgoal_id !== this.subgoal_id) {
            console.log(`[planner] skipped an event about an earlier subgoal (${event.kind})`);
            return null;
        }
        if (this.done && event.kind !== 'summary') return null;
        const n = ++this.calls;
        console.log(`[planner] call ${n}: ${event.kind}`);
        // the fixed part goes before CACHE_BREAK, so it is sent as a message of its own and its input is cached
        // (gpt.js). Put in a user message instead, strictFormat would join it to the variable part
        const system = this.fixedPrompt() + '\n' + CACHE_BREAK + '\n' + await this.variablePrompt(event);
        let out = null;
        for (let attempt = 1; attempt <= 2 && !out; attempt++) {
            const t0 = Date.now();
            const res = await this.model.sendRequest([], system);
            this.saveLog(n, attempt, event.kind, system, res);
            out = this.validate(parseJson(res), event);
            console.log(`[planner] call ${n} answered in ${Date.now() - t0} ms${out ? '' : ' (could not be read)'}`);
            if (!out) console.warn('[planner] response:', res);
        }
        if (!out) {
            console.warn(`[planner] call ${n} failed`);
            await this.fallback(event);
            return null;
        }
        console.log(`[planner] call ${n} decision: ${out.decision}`);
        await this.apply(out, event);
        this.sideWork();
        if (event.kind !== 'summary') return null;
        if (typeof out.executor_memory === 'string' && out.executor_memory.trim()) return out.executor_memory;
        console.warn('[planner] no executor_memory in the response');
        return null;
    }

    validate(out, event) {
        if (!out) return null;
        if (!['continue', 'new_subgoal', 'goal_complete'].includes(out.decision)) return null;
        if (out.decision === 'new_subgoal' && !(typeof out.subgoal === 'string' && out.subgoal.trim())) return null;
        if (out.decision === 'continue' && this.subgoal === null) return null; // nothing to continue
        return out;
    }

    async apply(out, event) {
        const log = typeof out.log === 'string' && out.log.trim() ? out.log.trim() : out.decision;
        this.addLog(`(${event.kind}) ${log}`);
        console.log(`[planner] call ${this.calls} log: ${log.replace(/\s+/g, ' ')}`);
        if (Array.isArray(out.add_notes)) {
            for (const note of out.add_notes) {
                if (typeof note === 'string' && note.trim())
                    this.notes.push({ id: this.next_note_id++, text: note.trim() });
            }
        }
        if (typeof out.plan === 'string' && out.plan.trim()) {
            this.plan = cut(out.plan, this.plan_max_chars);
            console.log(`[planner] plan updated: ${this.plan.replace(/\s+/g, ' ')}`);
        }

        if (out.decision === 'goal_complete') {
            this.done = true;
            this.subgoal = null;
            this.subgoal_id++;
            console.log(GOAL_COMPLETE_MARKER);
            await this.run('!endGoal', {});
        }
        else if (out.decision === 'new_subgoal') {
            let text = out.subgoal.trim();
            if (typeof out.done_when === 'string' && out.done_when.trim()) text += ` Done when: ${out.done_when.trim()}`;
            if (typeof out.tip === 'string' && out.tip.trim()) text += ` Tip: ${out.tip.trim()}`;
            await this.assign(text, out.interrupt === true);
        }
        else if (!this.agent.self_prompter.isActive()) {
            // continue, but the executor has stopped: give it the same subgoal again
            await this.assign(this.subgoal, false, true);
        }
    }

    // again: the same subgoal given again after the executor stopped, which keeps counting how long it has run
    async assign(text, interrupt, again = false) {
        if (!again) {
            this.subgoal_given_at = this.calls;
            this.subgoal_checks = 0;
            this.subgoal_prompts = this.agent.prompts_started ?? 0;
        }
        this.subgoal = text;
        this.subgoal_id++;
        if (interrupt && this.agent.self_prompter.isActive()) {
            console.log('[planner] stopping the current action');
            await this.run('!stop', {});
        }
        console.log(`[planner] subgoal ${this.subgoal_id}: ${text}`);
        await this.run('!goal', { prompt: text });
    }

    // a call that could not be read twice. The summary falls back to the executor's own (History);
    // otherwise the executor is given the overall goal itself, so it never stands idle
    async fallback(event) {
        if (event.kind === 'summary') return;
        if (event.kind === 'executor_stopped' || this.subgoal === null) {
            console.warn('[planner] the executor works on the overall goal itself for now');
            await this.assign(this.goal, false);
        }
    }

    // runs a command on the executor the way a player or ADMIN does, so it is told with its next prompt
    async run(name, params) {
        this.issuing++;
        try {
            return await this.agent.runUserCommand(PLANNER_SOURCE, buildCommand(name, params));
        } finally {
            this.issuing--;
        }
    }

    // with Mindcraft's log_all_prompts (LOG_ALL), each planner request and reply is kept, like the bot's prompts
    saveLog(n, attempt, kind, prompt, response) {
        if (!settings.log_all_prompts) return;
        try {
            const dir = `./bots/${this.agent.name}/logs`;
            mkdirSync(dir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            writeFileSync(`${dir}/planner_${stamp}_call${n}_${attempt}_${kind}.txt`,
                `[${stamp}] planner call ${n} (${kind}), attempt ${attempt}\nPrompt:\n${prompt}\n\nResponse:\n${response}\n`);
        } catch (err) {
            console.warn('[planner] could not save the prompt log:', err.message);
        }
    }

    // ---- prompts ----

    fixedPrompt() {
        if (!this.fixed_prompt) {
            this.fixed_prompt = FIXED_PROMPT
                .replaceAll('$NAME', () => this.agent.name)
                .replaceAll('$PLAN_MAX', () => String(this.plan_max_chars))
                .replaceAll('$COMMAND_DOCS', () => getCommandDocs(this.agent));
        }
        return this.fixed_prompt;
    }

    async variablePrompt(event) {
        const agent = this.agent;
        let status = await getCommand('!stats').perform(agent) + '\n';
        status += await getCommand('!entities').perform(agent) + '\n';
        status += await getCommand('!nearbyBlocks').perform(agent) + '\n';
        status += await getCommand('!inventory').perform(agent);

        const chunk = event.chunk ?? [];
        const in_chunk = new Set(chunk);
        const rest = agent.history.turns.filter(t => !in_chunk.has(t));
        let executor_state = '';
        if (this.subgoal !== null) {
            this.subgoal_checks++;
            executor_state = agent.self_prompter.isActive() ? ' (the executor is working on it)' : ' (the executor has stopped)';
            executor_state += `\nYou gave it in your call ${this.subgoal_given_at}. This is your check ${this.subgoal_checks} of it ` +
                `since then, and the executor has responded ${(agent.prompts_started ?? 0) - this.subgoal_prompts} times on it.`;
        }

        const parts = [
            `EVENT: ${event.text}`,
            `OVERALL GOAL: ${this.goal}`,
            `CURRENT SUBGOAL: ${this.subgoal ?? '(none)'}${executor_state}`,
            `YOUR PLAN AND ADVICE (the executor sees this):\n${this.plan || '(empty)'}`,
            `YOUR NOTES (${this.notes.length}):\n${this.notes.map(x => `[${x.id}] ${x.text}`).join('\n') || '(none)'}`,
            `YOUR MEMORY (summary of your older log entries):\n${this.memory || '(empty)'}`,
            `YOUR LOG (latest last):\n${this.log.map(x => `[${x.n}] ${x.text}`).join('\n') || '(empty)'}`,
            `BOT STATUS NOW:\n${status}`,
            `EXECUTOR MEMORY:\n${agent.history.memory || '(empty)'}`,
        ];
        if (chunk.length > 0) {
            parts.push(`EXECUTOR CONVERSATION, OLDER PART (to be summarized):\n${formatTurns(chunk)}`);
            parts.push(`EXECUTOR CONVERSATION, NEWER PART:\n${formatTurns(rest) || '(empty)'}`);
            parts.push(SUMMARY_TASK.replaceAll('$MAX_MEMORY_CHARS', () => String(this.memory_max_chars)));
        }
        else {
            parts.push(`EXECUTOR RECENT CONVERSATION:\n${formatTurns(rest) || '(empty)'}`);
        }
        parts.push('Respond with the JSON object.');
        return parts.join('\n\n');
    }

    // ---- its own log and notes ----

    addLog(text) {
        this.log.push({ n: this.calls, text });
    }

    // on the side: neither holds up the planner's calls. Entries added meanwhile are kept
    sideWork() {
        if (this.log.length >= this.log_max && !this.log_summary) {
            const chunk = this.log.slice(0, Math.floor(this.log_max * 0.75));
            console.log(`[planner] summarizing ${chunk.length} log entries on the side`);
            this.log_summary = this.summarizeLog(chunk)
                .catch(err => console.warn('[planner] log summary failed:', err.message))
                .finally(() => { this.log_summary = null; });
        }
        if (this.notes.length > this.notes_max && !this.notes_pruning) {
            const snapshot = [...this.notes];
            console.log(`[planner] pruning notes on the side (${snapshot.length})`);
            this.notes_pruning = this.pruneNotes(snapshot)
                .catch(err => console.warn('[planner] pruning notes failed:', err.message))
                .finally(() => { this.notes_pruning = null; });
        }
    }

    async summarizeLog(chunk) {
        const system = LOG_SUMMARY_PROMPT.replaceAll('$NAME', () => this.agent.name)
            .replaceAll('$MAX_MEMORY_CHARS', () => String(this.memory_max_chars));
        const user = `OLD MEMORY:\n${this.memory || '(empty)'}\n\nOLDEST LOG ENTRIES:\n` +
            chunk.map(x => `[${x.n}] ${x.text}`).join('\n');
        const res = await this.side_model.sendRequest([{ role: 'user', content: user }], system);
        if (typeof res !== 'string' || !res.trim() || res === 'My brain disconnected, try again.') {
            console.warn('[planner] log summary came back empty, keeping the log as it is');
            return;
        }
        this.memory = cut(res, Math.round(this.memory_max_chars * 1.5));
        const done = new Set(chunk);
        this.log = this.log.filter(x => !done.has(x));
        console.log(`[planner] log summarized (${chunk.length} entries)`);
    }

    async pruneNotes(snapshot) {
        const system = NOTES_PRUNE_PROMPT.replaceAll('$NAME', () => this.agent.name)
            .replaceAll('$COUNT', () => String(snapshot.length))
            .replaceAll('$MAX', () => String(this.notes_max))
            .replaceAll('$PRUNE', () => String(this.notes_prune));
        const user = 'NOTES:\n' + snapshot.map(x => `[${x.id}] ${x.text}`).join('\n');
        const out = parseJson(await this.side_model.sendRequest([{ role: 'user', content: user }], system));
        const ids = new Set(snapshot.map(x => x.id));
        const remove = new Set(Array.isArray(out?.delete) ? out.delete.filter(id => ids.has(id)).slice(0, this.notes_prune) : []);
        if (remove.size === 0) {
            console.warn('[planner] pruning notes: no valid ids, trying again later');
            return;
        }
        this.notes = this.notes.filter(x => !remove.has(x.id));
        console.log(`[planner] deleted ${remove.size} notes`);
    }
}
