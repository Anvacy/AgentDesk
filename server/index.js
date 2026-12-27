import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import archiver from 'archiver';
import {
  CODEX_BIN,
  MAX_UPLOAD_MB,
  MODEL_API_KEY,
  MODEL_MAX_BODY_BYTES,
  MODEL_BASE_URL,
  MODEL_NAME,
  PORT,
  configProblems,
} from './config.js';
import * as store from './store.js';
import * as runner from './runner.js';
import { PathError, listFiles, resolveInWorkspace, safeFileName } from './files.js';
import { createLlmProxy } from './llmProxy.js';
import { writeCodexConfig } from './codexSetup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(__dirname, '../web/dist');

// ---------- boot ----------
store.init();
writeCodexConfig();
runner.recoverInterrupted();

const proxy = createLlmProxy({
  baseUrl: MODEL_BASE_URL,
  apiKey: MODEL_API_KEY,
  maxBodyBytes: MODEL_MAX_BODY_BYTES,
  log: (m) => console.log(m),
});
runner.setProxyToken(proxy.token);

let codexVersion = null;
execFile(CODEX_BIN, ['--version'], (err, stdout) => {
  codexVersion = err ? null : stdout.trim();
  console.log(codexVersion ? `[boot] agent CLI: ${codexVersion}` : `[boot] WARNING: cannot run "${CODEX_BIN}": ${err.message}`);
});
if (configProblems().length) {
  console.log(`[boot] WARNING: missing configuration: ${configProblems().join(', ')} (see .env.example)`);
}

const app = express();
app.disable('x-powered-by');

// Model API proxy for the agent process (loopback + token only). Mounted before
// the JSON body parser because it forwards raw bodies.
app.use('/llm/v1', (req, res) => proxy.handler(req, res));

app.use(express.json({ limit: '2mb' }));

// ---------- helpers ----------
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function requireSession(req, res, next) {
  const session = store.getSession(req.params.id);
  if (!session) return res.status(404).json({ error: '会话不存在' });
  req.session = session;
  req.workspace = store.workspaceDir(session.id);
  next();
}

const publicSession = (s) => ({ ...s, running: runner.isRunning(s.id) });

// ---------- API ----------
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    model: MODEL_NAME || null,
    agent: codexVersion,
    missingConfig: configProblems(),
    runningCount: runner.runningCount(),
  });
});

app.get('/api/sessions', (req, res) => {
  res.json(store.listSessions().map(publicSession));
});

app.post('/api/sessions', (req, res) => {
  res.status(201).json(publicSession(store.createSession(req.body?.title)));
});

app.patch('/api/sessions/:id', requireSession, (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 80);
  if (!title) return res.status(400).json({ error: '标题不能为空' });
  res.json(publicSession(store.updateSession(req.session.id, { title, autoTitle: false }, { touch: false })));
});

app.delete(
  '/api/sessions/:id',
  requireSession,
  wrap(async (req, res) => {
    await runner.cancelTurn(req.session.id);
    store.deleteSession(req.session.id);
    res.json({ ok: true });
  }),
);

app.post('/api/sessions/:id/messages', requireSession, (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: '消息不能为空' });
  if (configProblems().length) {
    return res.status(503).json({ error: `服务端缺少配置：${configProblems().join('、')}，请检查 .env` });
  }
  const attachments = Array.isArray(req.body?.attachments)
    ? req.body.attachments.filter((a) => typeof a === 'string').slice(0, 50)
    : [];
  try {
    runner.startTurn(req.session.id, text, attachments);
    res.status(202).json(publicSession(store.getSession(req.session.id)));
  } catch (err) {
    if (err instanceof runner.RunError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});

app.post(
  '/api/sessions/:id/cancel',
  requireSession,
  wrap(async (req, res) => {
    const stopped = await runner.cancelTurn(req.session.id);
    res.json({ ok: true, stopped });
  }),
);

// Timeline as Server-Sent Events: replay what the client has not seen, then follow live.
app.get('/api/sessions/:id/events', requireSession, (req, res) => {
  const id = req.session.id;
  const after = Number(req.headers['last-event-id'] ?? req.query.after ?? 0) || 0;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event) => res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
  // Replay and subscribe happen in the same tick, so no event can fall in between.
  for (const event of store.readEvents(id, after)) send(event);
  res.write('event: ready\ndata: {}\n\n');
  const unsubscribe = store.subscribe(id, send);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    unsubscribe();
    clearInterval(ping);
  });
});

app.get('/api/sessions/:id/files', requireSession, (req, res) => {
  res.json(listFiles(req.workspace));
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(req.workspace, 'uploads');
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    // Browsers send UTF-8 names; multer decodes them as latin1.
    filename: (req, file, cb) => cb(null, safeFileName(Buffer.from(file.originalname, 'latin1').toString('utf8'))),
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 20 },
});

app.post('/api/sessions/:id/files', requireSession, upload.array('files', 20), (req, res) => {
  const saved = (req.files || []).map((f) => ({ path: `uploads/${f.filename}`, size: f.size }));
  store.updateSession(req.session.id, {});
  res.status(201).json(saved);
});

// Raw file access. Path-style URL so relative links inside generated HTML keep working.
app.get('/api/sessions/:id/raw/*', requireSession, (req, res) => {
  const abs = resolveInWorkspace(req.workspace, req.params[0]);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return res.status(404).json({ error: '文件不存在' });
  if (req.query.download) return res.download(abs, path.basename(abs), { dotfiles: 'allow' });
  // Agent-generated pages run in an opaque origin: they cannot call this API with the user's session.
  res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-modals allow-popups');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(abs, { dotfiles: 'allow' });
});

app.delete('/api/sessions/:id/raw/*', requireSession, (req, res) => {
  const abs = resolveInWorkspace(req.workspace, req.params[0]);
  if (abs === path.resolve(req.workspace)) return res.status(400).json({ error: '不能删除工作区根目录' });
  fs.rmSync(abs, { recursive: true, force: true });
  res.json({ ok: true });
});

app.get('/api/sessions/:id/archive', requireSession, (req, res) => {
  const name = `agentdesk-${req.session.id}.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  const zip = archiver('zip', { zlib: { level: 6 } });
  zip.on('error', () => res.destroy());
  zip.pipe(res);
  zip.glob('**/*', { cwd: req.workspace, dot: true, ignore: ['**/node_modules/**', '**/.git/**', '**/__pycache__/**', '**/.venv/**'] });
  zip.finalize();
});

app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

// ---------- web UI ----------
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  app.get('*', (req, res) => res.sendFile(path.join(WEB_DIST, 'index.html')));
}

// ---------- errors ----------
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof PathError) return res.status(400).json({ error: '非法的文件路径' });
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE' ? `单个文件不能超过 ${MAX_UPLOAD_MB} MB` : `上传失败：${err.message}`;
    return res.status(413).json({ error: message });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: '请求格式错误' });
  console.error('[error]', err);
  res.status(500).json({ error: '服务器内部错误' });
});

const server = app.listen(PORT, () => {
  console.log(`[boot] AgentDesk listening on http://localhost:${PORT} (model: ${MODEL_NAME || 'unset'})`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    runner.shutdown();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
