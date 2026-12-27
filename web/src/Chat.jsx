import { useEffect, useRef, useState } from 'react';
import Markdown from './Markdown.jsx';
import { formatDuration, prettyCommand } from './timeline.js';

const CHANGE_LABEL = { added: '新增', modified: '修改', deleted: '删除', add: '新增', update: '修改', delete: '删除' };

function FileChip({ path, change, onOpen }) {
  const deleted = change === 'deleted' || change === 'delete';
  return (
    <button
      className={`chip file-chip ${deleted ? 'deleted' : ''}`}
      disabled={deleted}
      onClick={() => onOpen(path)}
      title={deleted ? '文件已删除' : '点击预览'}
    >
      <span className={`chip-tag ${change}`}>{CHANGE_LABEL[change] || change}</span>
      {path}
    </button>
  );
}

function CommandItem({ item, live }) {
  const [open, setOpen] = useState(false);
  const inProgress = item.status === 'in_progress' || (item.phase !== 'completed' && item.exitCode == null);
  const failed = !inProgress && item.exitCode != null && item.exitCode !== 0;
  const state = inProgress ? (live ? 'running' : 'stopped') : failed ? 'failed' : 'ok';
  const icon = { running: <span className="spinner" />, stopped: '■', failed: '✕', ok: '✓' }[state];
  return (
    <div className={`step command ${state}`}>
      <button className="step-head" onClick={() => setOpen(!open)}>
        <span className="step-icon">{icon}</span>
        <span className="step-label">执行命令</span>
        <code className="step-cmd">{prettyCommand(item.command)}</code>
        {failed && <span className="exit-code">退出码 {item.exitCode}</span>}
        <span className="caret">{open ? '▾' : '▸'}</span>
      </button>
      {open && <pre className="step-output">{item.output || (inProgress ? '（执行中，暂无输出）' : '（无输出）')}</pre>}
    </div>
  );
}

function Item({ item, live, onOpenFile }) {
  switch (item.kind) {
    case 'message':
      return (
        <div className="assistant-msg">
          <Markdown text={item.text} />
        </div>
      );
    case 'reasoning':
      return (
        <div className="step reasoning">
          <span className="step-icon">💭</span>
          <Markdown text={item.text} />
        </div>
      );
    case 'command':
      return <CommandItem item={item} live={live} />;
    case 'file_change':
      return (
        <div className="step file-change">
          <span className="step-icon">✎</span>
          <span className="step-label">修改文件</span>
          <div className="chips">
            {item.changes.map((c) => (
              <FileChip key={c.path} path={c.path} change={c.kind} onOpen={onOpenFile} />
            ))}
          </div>
        </div>
      );
    case 'todo':
      return (
        <div className="step todo">
          <div className="step-label">任务计划</div>
          <ul>
            {item.items.map((t, i) => (
              <li key={i} className={t.completed ? 'done' : ''}>
                <span>{t.completed ? '☑' : '☐'}</span> {t.text}
              </li>
            ))}
          </ul>
        </div>
      );
    case 'web_search':
      return (
        <div className="step">
          <span className="step-icon">🔍</span>
          <span className="step-label">搜索</span> {item.query}
        </div>
      );
    case 'tool':
      return (
        <div className="step">
          <span className="step-icon">⚙</span>
          <span className="step-label">调用工具</span> {item.name}
        </div>
      );
    case 'notice':
      return <div className="step notice">⚠ {item.message}</div>;
    default:
      return null;
  }
}

function Elapsed({ since }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span>{formatDuration(Date.now() - since)}</span>;
}

function Turn({ turn, isLast, onOpenFile, onRetry, onContinue, busy }) {
  const live = !turn.end;
  const end = turn.end;
  const produced = (end?.changedFiles || []).filter((f) => !f.path.startsWith('uploads/') || f.change !== 'added');
  return (
    <div className="turn">
      {turn.user && (
        <div className="user-msg">
          <div className="bubble">
            {turn.user.text}
            {turn.user.attachments.length > 0 && (
              <div className="chips attachments">
                {turn.user.attachments.map((p) => (
                  <button key={p} className="chip" onClick={() => onOpenFile(p)}>
                    📎 {p.replace(/^uploads\//, '')}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="assistant">
        {turn.items.map((item) => (
          <Item key={item.itemId} item={item} live={live} onOpenFile={onOpenFile} />
        ))}

        {live && (
          <div className="working">
            <span className="spinner" /> 助手正在工作… <Elapsed since={turn.startedAt || Date.now()} />
            {turn.notices.length > 0 && <span className="muted">（{turn.notices[turn.notices.length - 1]}）</span>}
          </div>
        )}

        {end?.kind === 'completed' && (
          <div className="turn-end">
            <div className="turn-meta">
              ✓ 已完成 · 用时 {formatDuration(end.durationMs)}
              {end.usage ? ` · ${(end.usage.input_tokens || 0) + (end.usage.output_tokens || 0)} tokens` : ''}
            </div>
            {produced.length > 0 && (
              <div className="produced">
                <div className="produced-title">本轮成果（{produced.length} 个文件，点击预览）</div>
                <div className="chips">
                  {produced.map((f) => (
                    <FileChip key={f.path} path={f.path} change={f.change} onOpen={onOpenFile} />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {end?.kind === 'failed' && (
          <div className="card error">
            <div className="card-title">任务失败</div>
            <pre className="card-body">{end.message}</pre>
            <div className="muted">已完成的文件改动仍保留在工作区。</div>
            {isLast && turn.user && (
              <div className="card-actions">
                <button className="btn primary" disabled={busy} onClick={() => onContinue()}>
                  让助手接着做
                </button>
                <button className="btn" disabled={busy} onClick={() => onRetry(turn.user.text, turn.user.attachments)}>
                  从头重试这条消息
                </button>
              </div>
            )}
          </div>
        )}

        {end?.kind === 'cancelled' && (
          <div className="card neutral">
            <div className="card-title">已停止</div>
            <div className="muted">你停止了这次任务，已产生的文件改动仍保留。可以继续发送新的指示。</div>
          </div>
        )}

        {end?.kind === 'interrupted' && (
          <div className="card warn">
            <div className="card-title">任务被中断</div>
            <div className="muted">服务重启导致这次任务没有跑完，会话上下文和文件都还在。</div>
            {isLast && (
              <button className="btn" disabled={busy} onClick={() => onContinue()}>
                让助手继续
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const EXAMPLES = [
  { label: '开发一个小工具', text: '帮我开发一个番茄钟网页小工具：单个 HTML 文件，可以开始、暂停、重置，默认 25 分钟，结束时有提示。' },
  { label: '分析上传的材料', text: '我上传了一份数据，请帮我分析其中的主要趋势和异常，画出关键图表，并整理成一份 Markdown 报告。' },
  { label: '整理一份报告', text: '请根据我上传的会议记录，整理出一份结构清晰的纪要：结论、待办事项（含负责人和截止时间）、遗留问题。' },
];

export default function Chat({
  session, turns, loaded, running, sending, connection, attachments, uploading,
  onSend, onCancel, onUpload, onRemoveAttachment, onOpenFile,
}) {
  const [text, setText] = useState('');
  const [dragging, setDragging] = useState(false);
  const scrollRef = useRef(null);
  const stickRef = useRef(true);
  const fileInput = useRef(null);
  const busy = running || sending;

  // Drafts are per session.
  useEffect(() => {
    setText('');
    stickRef.current = true;
  }, [session.id]);

  // Follow new output unless the user scrolled up to read something.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  });

  const submit = () => {
    const value = text.trim();
    if (!value || busy) return;
    stickRef.current = true;
    onSend(value, attachments).then((ok) => ok && setText(''));
  };

  return (
    <main
      className={`chat ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (e.dataTransfer.files?.length) onUpload([...e.dataTransfer.files]);
      }}
    >
      <header className="chat-head">
        <div className="chat-title">{session.title}</div>
        {connection === 'reconnecting' && <span className="badge warn">连接中断，正在重连…</span>}
        {running && <span className="badge running"><span className="spinner" /> 执行中</span>}
      </header>

      <div
        className="chat-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {loaded && turns.length === 0 && (
          <div className="welcome">
            <h2>交给助手一件事</h2>
            <p className="muted">
              它在云端的独立工作区里写代码、跑命令、处理你上传的文件。过程会实时显示在这里，成果出现在右侧的文件面板。
              关掉页面任务也会继续，回来就能接着聊。
            </p>
            <div className="examples">
              {EXAMPLES.map((ex) => (
                <button key={ex.label} className="example" onClick={() => setText(ex.text)}>
                  <strong>{ex.label}</strong>
                  <span>{ex.text}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {!loaded && <div className="muted center">正在加载会话…</div>}
        {turns.map((turn, i) => (
          <Turn
            key={turn.turn}
            turn={turn}
            isLast={i === turns.length - 1}
            busy={busy}
            onOpenFile={onOpenFile}
            onRetry={(t, a) => onSend(t, a)}
            onContinue={() => onSend('请继续完成刚才没做完的任务，直接利用工作区里已有的成果，不要从头重做。', [])}
          />
        ))}
      </div>

      <footer className="composer">
        {(attachments.length > 0 || uploading) && (
          <div className="chips pending">
            {attachments.map((p) => (
              <span key={p} className="chip">
                📎 {p.replace(/^uploads\//, '')}
                <button className="chip-x" title="不随本条消息提及（文件仍保留在工作区）" onClick={() => onRemoveAttachment(p)}>
                  ×
                </button>
              </span>
            ))}
            {uploading && <span className="chip"><span className="spinner" /> 上传中…</span>}
          </div>
        )}
        <div className="composer-row">
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) onUpload([...e.target.files]);
              e.target.value = '';
            }}
          />
          <button className="btn" title="上传文件到工作区（也可以直接拖进来）" onClick={() => fileInput.current?.click()}>
            📎 上传
          </button>
          <textarea
            value={text}
            placeholder={running ? '助手正在工作，完成或停止后可以继续发送…' : '描述你想让助手做的事，Enter 发送，Shift+Enter 换行'}
            rows={Math.min(8, Math.max(2, text.split('\n').length))}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          {running ? (
            <button className="btn danger" onClick={onCancel}>
              ■ 停止
            </button>
          ) : (
            <button className="btn primary" disabled={!text.trim() || busy} onClick={submit}>
              发送
            </button>
          )}
        </div>
      </footer>
      {dragging && <div className="drop-overlay">松开鼠标，把文件上传到这个会话的工作区</div>}
    </main>
  );
}
