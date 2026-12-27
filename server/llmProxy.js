// Local compatibility proxy between Codex CLI and the model API.
//
// Why it exists (both verified against the exam platform's API):
//   1. Codex sends hosted tools (web_search, ...) but the platform only accepts
//      client-executed `function` / `custom` tools -> request rejected.
//   2. Any `reasoning.effort` value makes the platform return HTTP 400.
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
 * @param {{ baseUrl: string, apiKey: string, log?: (msg: string) => void }} opts
 * @returns {{ token: string, handler: (req, res) => Promise<void> }}
 *   `handler` expects req.url to be the path *below* the mount point (e.g. "/responses").
 */
export function createLlmProxy({ baseUrl, apiKey, log = () => {} }) {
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
        if (isJson && req.url.split('?')[0].endsWith('/responses')) {
          const { body, dropped } = sanitizeResponsesBody(JSON.parse(payload.toString('utf8')));
          for (const d of dropped) {
            if (!seenDrops.has(d)) {
              seenDrops.add(d);
              log(`[llm-proxy] stripping unsupported field for upstream: ${d}`);
            }
          }
          payload = Buffer.from(JSON.stringify(body));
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
