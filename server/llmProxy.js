// Local compatibility proxy between Codex CLI and the model API.
//
// Why it exists (both verified against the exam platform's API):
//   1. Codex sends hosted tools (web_search, ...) but the platform only accepts
//      client-executed `function` / `custom` tools -> request rejected.
//   2. Any `reasoning.effort` value makes the platform return HTTP 400.
//   3. Request bodies above roughly 1-2 MB are rejected with HTTP 413, which a
//      thread hits as soon as the agent looks at a few images it generated.
// It also keeps the real API key on the server side: Codex only ever sees a
// random per-boot token that is useless outside this container.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const CLIENT_TOOL_TYPES = new Set(['function', 'custom']);
const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** Pure request-body adaptation, exported for tests. Returns { body, dropped }. */
export function sanitizeResponsesBody(body) {
  if (!body || typeof body !== 'object') return { body, dropped: [] };
  const out = { ...body };
  const dropped = [];

  if (Array.isArray(out.tools)) {
    const kept = [];
    for (const tool of out.tools) {
      if (tool && CLIENT_TOOL_TYPES.has(tool.type)) kept.push(tool);
      else dropped.push(`tool:${tool?.type ?? 'unknown'}`);
    }
    if (kept.length) {
      out.tools = kept;
    } else {
      delete out.tools;
      delete out.tool_choice;
      delete out.parallel_tool_calls;
    }
  }

  if (out.reasoning && typeof out.reasoning === 'object' && 'effort' in out.reasoning) {
    const { effort, ...rest } = out.reasoning;
    dropped.push(`reasoning.effort:${effort}`);
    if (Object.keys(rest).length) out.reasoning = rest;
    else delete out.reasoning;
  }

  return { body: out, dropped };
}

const IMAGE_NOTE =
  '[图片内容已省略：模型接口限制了请求体大小，较早查看的图片无法继续保留在上下文中。如需了解图像内容，请用代码检查生成它的数据。]';
const OUTPUT_KEEP = 1500;

const byteSize = (value) => Buffer.byteLength(JSON.stringify(value));

/**
 * The upstream API rejects large request bodies (HTTP 413). The whole thread
 * history is re-sent on every request, so one oversized item would make a
 * session permanently unusable. When over budget, drop the cheapest context
 * first: images (oldest first), then the middle of long tool outputs, then long
 * text inside the oldest items of the thread.
 * Returns { body, actions } - `body` is a copy when anything changed.
 */
export function shrinkToFit(body, maxBytes) {
  const actions = [];
  if (!body || !Array.isArray(body.input) || byteSize(body) <= maxBytes) return { body, actions };
  const out = structuredClone(body);

  // 1) images, oldest first
  let images = 0;
  outer: for (const item of out.input) {
    for (const key of ['content', 'output']) {
      const parts = item?.[key];
      if (!Array.isArray(parts)) continue;
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]?.type !== 'input_image') continue;
        parts[i] = { type: 'input_text', text: IMAGE_NOTE };
        images++;
        if (byteSize(out) <= maxBytes) break outer;
      }
    }
  }
  if (images) actions.push(`images:${images}`);

  // 2) long tool outputs, oldest first
  if (byteSize(out) > maxBytes) {
    let outputs = 0;
    const clip = (text) =>
      `${text.slice(0, OUTPUT_KEEP)}\n…[中间 ${text.length - OUTPUT_KEEP * 2} 个字符因请求体大小限制被省略]…\n${text.slice(-OUTPUT_KEEP)}`;
    for (const item of out.input) {
      if (!item || !/_output$/.test(item.type || '')) continue;
      if (typeof item.output === 'string' && item.output.length > OUTPUT_KEEP * 3) {
        item.output = clip(item.output);
        outputs++;
      } else if (Array.isArray(item.output)) {
        for (const part of item.output) {
          if (typeof part?.text === 'string' && part.text.length > OUTPUT_KEEP * 3) {
            part.text = clip(part.text);
            outputs++;
          }
        }
      }
      if (outputs && byteSize(out) <= maxBytes) break;
    }
    if (outputs) actions.push(`tool_outputs:${outputs}`);
  }

  // 3) still too big: the history itself is long (Codex already caps each tool
  //    output at ~4 KB, but big heredoc scripts in commands and many turns add up).
  //    Compress long text inside the oldest items, keeping instructions and the
  //    most recent exchange intact.
  let size = byteSize(out);
  if (size > maxBytes) {
    let items = 0;
    const end = out.input.length - PROTECT_TAIL;
    for (let i = PROTECT_HEAD; i < end && size > maxBytes; i++) {
      const item = out.input[i];
      if (!item || item.type === 'reasoning' || item.role === 'developer' || item.role === 'system') continue;
      const before = byteSize(item);
      let changed = false;
      if (typeof item.arguments === 'string') {
        // Tool-call arguments must stay valid JSON: clip the strings inside.
        try {
          const [value, clipped] = clipDeep(JSON.parse(item.arguments));
          if (clipped) {
            item.arguments = JSON.stringify(value);
            changed = true;
          }
        } catch {
          // not JSON - leave untouched
        }
      }
      for (const key of ['output', 'input']) {
        const clipped = clipText(item[key]);
        if (clipped !== null) {
          item[key] = clipped;
          changed = true;
        }
      }
      for (const key of ['content', 'output']) {
        if (!Array.isArray(item[key])) continue;
        for (const part of item[key]) {
          const clipped = part && part.type !== 'input_image' ? clipText(part.text) : null;
          if (clipped !== null) {
            part.text = clipped;
            changed = true;
          }
        }
      }
      if (changed) {
        items++;
        size -= before - byteSize(item);
      }
    }
    if (items) actions.push(`old_items:${items}`);
  }

  return { body: out, actions };
}

const PROTECT_HEAD = 2; // instructions / environment context at the start of the thread
const PROTECT_TAIL = 8; // the most recent exchange
const DEEP_KEEP = 300;

/** Middle-clip a long string; null when it is short enough to keep. */
function clipText(text) {
  if (typeof text !== 'string' || text.length <= DEEP_KEEP * 3) return null;
  return `${text.slice(0, DEEP_KEEP)}\n…[中间 ${text.length - DEEP_KEEP * 2} 个字符因请求体大小限制被省略]…\n${text.slice(-DEEP_KEEP)}`;
}

/** Clip every long string inside a JSON value. Returns [value, changed]. */
function clipDeep(value) {
  if (typeof value === 'string') {
    const clipped = clipText(value);
    return clipped === null ? [value, false] : [clipped, true];
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const [next, c] = clipDeep(v);
      changed = changed || c;
      return next;
    });
    return [out, changed];
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const [next, c] = clipDeep(v);
      out[k] = next;
      changed = changed || c;
    }
    return [out, changed];
  }
  return [value, false];
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function isLoopback(req) {
  const addr = req.socket.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * @param {{ baseUrl: string, apiKey: string, maxBodyBytes?: number, log?: (msg: string) => void }} opts
 * @returns {{ token: string, handler: (req, res) => Promise<void> }}
 *   `handler` expects req.url to be the path *below* the mount point (e.g. "/responses").
 */
export function createLlmProxy({ baseUrl, apiKey, maxBodyBytes = 1_000_000, log = () => {} }) {
  const token = crypto.randomBytes(24).toString('hex');
  const seenDrops = new Set();

  async function handler(req, res) {
    // Only the agent process inside this container may use the proxy.
    if (!isLoopback(req) || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'forbidden' } }));
      return;
    }

    const upstreamUrl = baseUrl + req.url;
    const controller = new AbortController();
    res.on('close', () => controller.abort());

    try {
      const headers = { Authorization: `Bearer ${apiKey}` };
      for (const name of ['content-type', 'accept']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }

      let payload;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        payload = await readBody(req);
        const isJson = (req.headers['content-type'] || '').includes('application/json');
        // `/responses` and anything below it (e.g. `/responses/compact`) carries the same body shape.
        if (isJson && /^\/responses(\/|$)/.test(req.url.split('?')[0])) {
          const { body, dropped } = sanitizeResponsesBody(JSON.parse(payload.toString('utf8')));
          for (const d of dropped) {
            if (!seenDrops.has(d)) {
              seenDrops.add(d);
              log(`[llm-proxy] stripping unsupported field for upstream: ${d}`);
            }
          }
          const before = byteSize(body);
          const fitted = shrinkToFit(body, maxBodyBytes);
          if (fitted.actions.length) {
            log(
              `[llm-proxy] request ${Math.round(before / 1024)} KB over the ${Math.round(maxBodyBytes / 1024)} KB budget; ` +
                `trimmed ${fitted.actions.join(', ')} -> ${Math.round(byteSize(fitted.body) / 1024)} KB`,
            );
          }
          payload = Buffer.from(JSON.stringify(fitted.body));
        }
      }

      const upstream = await fetch(upstreamUrl, {
        method: req.method,
        headers,
        body: payload,
        signal: controller.signal,
      });

      const outHeaders = { 'Cache-Control': 'no-cache' };
      const contentType = upstream.headers.get('content-type');
      if (contentType) outHeaders['Content-Type'] = contentType;
      res.writeHead(upstream.status, outHeaders);
      if (!upstream.ok) log(`[llm-proxy] upstream ${req.method} ${req.url} -> HTTP ${upstream.status}`);
      if (upstream.body) {
        Readable.fromWeb(upstream.body)
          .on('error', () => res.end())
          .pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      log(`[llm-proxy] ${req.method} ${req.url} failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `模型服务不可达: ${err.message}`, type: 'proxy_error' } }));
    }
  }

  return { token, handler };
}
