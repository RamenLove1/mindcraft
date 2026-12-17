import OpenAIApi from 'openai';
import { getKey, hasKey } from '../utils/keys.js';
import { strictFormat } from '../utils/text.js';
import { appendFileSync } from 'fs';

// A prompt template may put this marker after its fixed part (the part that is the same on every call). On
// chat.completions the fixed part is then sent as its own system message, so the endpoint's prompt cache can reuse
// it (it is reused only up to a message boundary). Without the marker, messages are built exactly as before.
export const CACHE_BREAK = '<<<CACHE_BREAK>>>';
function splitAtCacheBreak(systemMessage) {
    const i = systemMessage.indexOf(CACHE_BREAK);
    if (i < 0) return [null, systemMessage];
    return [systemMessage.slice(0, i).trimEnd(), systemMessage.slice(i + CACHE_BREAK.length).trimStart()];
}

// Append one JSON line per chat request to $USAGE_LOG (if set), for token / cost accounting.
function logUsage(model, usage, ms, served_model, role) {
    const path = process.env.USAGE_LOG;
    if (!path || !usage) return;
    const line = {
        t: new Date().toISOString(),
        model,
        served_model: served_model ?? null, // the exact version the endpoint used (e.g. gpt-6-luna-2026-09-22)
        prompt: usage.prompt_tokens,
        cached: usage.prompt_tokens_details?.cached_tokens ?? 0,
        completion: usage.completion_tokens,
        reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0,
        ms,
        ...(role ? { role } : {}), // set on a model used for something else than playing, e.g. the planner
    };
    try { appendFileSync(path, JSON.stringify(line) + '\n'); } catch (e) { console.warn('usage log failed:', e.message); }
}

export class GPT {
    static prefix = 'openai';
    constructor(model_name, url, params) {
        // params.api_key_env: name of the env var / keys.json entry holding this model's key,
        // for gateways that issue one key per model. Not sent to the API.
        // params.base_url_env: read the endpoint URL from an env var instead of committing it.
        let key_name = 'OPENAI_API_KEY';
        if (params?.api_key_env || params?.base_url_env) {
            params = { ...params };
            if (params.api_key_env) {
                key_name = params.api_key_env;
                delete params.api_key_env;
            }
            if (params.base_url_env) {
                url = process.env[params.base_url_env];
                if (!url)
                    throw new Error(`Env var "${params.base_url_env}" (base_url_env) is not set!`);
                delete params.base_url_env;
            }
        }
        this.model_name = model_name;
        this.params = params;
        this.url = url; // store so that we know whether a custom URL has been set

        let config = {};
        if (url)
            config.baseURL = url;

        if (hasKey('OPENAI_ORG_ID'))
            config.organization = getKey('OPENAI_ORG_ID');

        config.apiKey = getKey(key_name);

        this.openai = new OpenAIApi(config);
    }

    async sendRequest(turns, systemMessage, stop_seq='***') {
        let messages = strictFormat(turns);
        messages = messages.map(message => {
            message.content += stop_seq;
            return message;
        });
        let model = this.model_name || "gpt-5.4-mini";

        let res = null;

        try {
            console.log('Awaiting openai api response from model', model);
            // if a custom URL is set, use chat.completions
            // because custom "OpenAI-compatible" endpoints likely do not have responses endpoint
            if (this.url) {
                const [fixed, rest] = splitAtCacheBreak(systemMessage);
                let messages = [{'role': 'system', 'content': rest}].concat(turns);
                messages = strictFormat(messages);
                if (fixed)
                    messages.unshift({ role: 'system', content: fixed });
                const pack = {
                    model: model,
                    messages,
                    stop: stop_seq,
                    ...(this.params || {})
                };
                // Reasoning models (o-series, gpt-5 and later, e.g. gpt-6-luna / gpt-6.1-sol)
                // reject 'stop' with a 400, so cut at stop_seq client-side instead.
                const rejects_stop = /^(o\d|gpt-([5-9]|\d{2}))/.test(model) || model.includes('5');
                if (rejects_stop) {
                    delete pack.stop;
                }
                const t0 = Date.now();
                let completion = await this.openai.chat.completions.create(pack);
                logUsage(model, completion.usage, Date.now() - t0, completion.model, this.usage_role);
                if (completion.choices[0].finish_reason == 'length')
                    throw new Error('Context length exceeded');
                console.log('Received.');
                res = completion.choices[0].message.content;
                if (rejects_stop && res) {
                    const stop_seq_index = res.indexOf(stop_seq);
                    res = stop_seq_index !== -1 ? res.slice(0, stop_seq_index) : res;
                }
            } 
            // otherwise, use responses
            else {
                let messages = strictFormat(turns);
                messages = messages.map(message => {
                    message.content += stop_seq;
                    return message;
                });
                const response = await this.openai.responses.create({
                    model: model,
                    instructions: systemMessage.replace(CACHE_BREAK, ''),
                    input: messages,
                    ...(this.params || {})
                });
                console.log('Received.');
                res = response.output_text;
                let stop_seq_index = res.indexOf(stop_seq);
                res = stop_seq_index !== -1 ? res.slice(0, stop_seq_index) : res;
            }
        }
        catch (err) {
            if ((err.message == 'Context length exceeded' || err.code == 'context_length_exceeded') && turns.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                return await this.sendRequest(turns.slice(1), systemMessage, stop_seq);
            } else if (err.message.includes('image_url')) {
                console.log(err);
                res = 'Vision is only supported by certain models.';
            } else {
                console.log(err);
                res = 'My brain disconnected, try again.';
            }
        }
        return res;
    }

    async sendVisionRequest(messages, systemMessage, imageBuffer) {
        if (this.url)
            return this.sendChatVisionRequest(messages, systemMessage, imageBuffer);
        const imageMessages = [...messages];
        imageMessages.push({
            role: "user",
            content: [
                { type: "input_text", text: systemMessage },
                {
                    type: "input_image",
                    image_url: `data:image/jpeg;base64,${imageBuffer.toString('base64')}`
                }
            ]
        });
        
        return this.sendRequest(imageMessages, systemMessage);
    }

    // Vision over chat.completions (custom "OpenAI-compatible" URLs). sendRequest cannot carry an image there:
    // it appends the stop sequence to every message's content, which turns an array content into a string,
    // and the image part has to be {type: 'image_url'} rather than the Responses API's 'input_image'.
    async sendChatVisionRequest(messages, systemMessage, imageBuffer) {
        const model = this.model_name || "gpt-5.4-mini";
        const [fixed, rest] = splitAtCacheBreak(systemMessage);
        const chat = strictFormat([{ role: 'system', content: rest }].concat(messages));
        if (fixed)
            chat.unshift({ role: 'system', content: fixed });
        chat.push({
            role: 'user',
            content: [
                { type: 'text', text: systemMessage },
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBuffer.toString('base64')}` } }
            ]
        });
        try {
            console.log('Awaiting openai vision response from model', model);
            const t0 = Date.now();
            const completion = await this.openai.chat.completions.create({ model, messages: chat, ...(this.params || {}) });
            logUsage(model, completion.usage, Date.now() - t0, completion.model, this.usage_role);
            console.log('Received.');
            return completion.choices[0].message.content;
        } catch (err) {
            console.log(err);
            return 'Vision request failed: ' + (err.message || err);
        }
    }

    /**
     * Sends ready-made chat messages as they are (a content may be a list of text and image parts), over
     * chat.completions, and returns the reply's text. For callers that build their own messages, like fine work.
     * Throws when the request fails.
     */
    async sendChat(messages) {
        const model = this.model_name || "gpt-5.4-mini";
        const t0 = Date.now();
        const completion = await this.openai.chat.completions.create({ model, messages, ...(this.params || {}) });
        logUsage(model, completion.usage, Date.now() - t0, completion.model, this.usage_role);
        return completion.choices[0].message.content ?? '';
    }

    async embed(text) {
        if (text.length > 8191)
            text = text.slice(0, 8191);
        const embedding = await this.openai.embeddings.create({
            model: this.model_name || "text-embedding-3-small",
            input: text,
            encoding_format: "float",
        });
        return embedding.data[0].embedding;
    }

}

const sendAudioRequest = async (text, model, voice, url) => {
    const payload = {
        model: model,
        voice: voice,
        input: text
    }

    let config = {};

    if (url)
        config.baseURL = url;

    if (hasKey('OPENAI_ORG_ID'))
        config.organization = getKey('OPENAI_ORG_ID');

    config.apiKey = getKey('OPENAI_API_KEY');

    const openai = new OpenAIApi(config);

    const mp3 = await openai.audio.speech.create(payload);
    const buffer = Buffer.from(await mp3.arrayBuffer());
    const base64 = buffer.toString("base64");
    return base64;
}

export const TTSConfig = {
    sendAudioRequest: sendAudioRequest,
    baseUrl: 'https://api.openai.com/v1',
}
