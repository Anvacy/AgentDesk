import { useState } from 'react';
import { relativeTime } from './timeline.js';

const STATUS_LABEL = { running: '执行中', error: '出错', interrupted: '已中断', idle: '' };

export default function Sidebar({ sessions, activeId, health, onSelect, onCreate, onRename, onDelete }) {
  const [editingId, setEditingId] = useState(null);
  const [draft, setDraft] = useState('');
  const [confirmId, setConfirmId] = useState(null);

  const commitRename = (id) => {
    const title = draft.trim();
    setEditingId(null);
    if (title) onRename(id, title);
  };

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="logo">A</span>
        <div>
          <div className="brand-name">AgentDesk</div>
          <div className="brand-sub">云端助手工作台</div>
        </div>
      </div>

      <button className="btn primary new-session" onClick={() => onCreate()}>
        ＋ 新建会话
      </button>

      <div className="session-list">
        {sessions.length === 0 && <div className="muted empty-hint">还没有会话</div>}
        {sessions.map((s) => {
          const status = s.running ? 'running' : s.status === 'running' ? 'idle' : s.status;
          return (
            <div
              key={s.id}
              className={`session-item ${s.id === activeId ? 'active' : ''}`}
              onClick={() => onSelect(s.id)}
              title={s.title}
            >
              <span className={`dot ${status}`} />
              <div className="session-main">
                {editingId === s.id ? (
                  <input
                    className="rename-input"
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onBlur={() => commitRename(s.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename(s.id);
                      if (e.key === 'Escape') setEditingId(null);
                    }}
                  />
                ) : (
                  <div className="session-title">{s.title}</div>
                )}
                <div className="session-meta">
                  {STATUS_LABEL[status] ? <span className={`status-text ${status}`}>{STATUS_LABEL[status]} · </span> : null}
                  {relativeTime(s.updatedAt)}
                </div>
              </div>
              {confirmId === s.id ? (
                <div className="session-actions always" onClick={(e) => e.stopPropagation()}>
                  <button className="link danger" onClick={() => { setConfirmId(null); onDelete(s.id); }}>
                    确认删除
                  </button>
                  <button className="link" onClick={() => setConfirmId(null)}>
                    取消
                  </button>
                </div>
              ) : (
                <div className="session-actions" onClick={(e) => e.stopPropagation()}>
                  <button className="icon-btn" title="重命名" onClick={() => { setEditingId(s.id); setDraft(s.title); }}>
                    ✎
                  </button>
                  <button className="icon-btn" title="删除会话及其文件" onClick={() => setConfirmId(s.id)}>
                    🗑
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="sidebar-foot">
        {health ? (
          <>
            <div title="Agent CLI">{health.agent || 'Agent CLI 不可用'}</div>
            <div title="模型">模型：{health.model || '未配置'}</div>
          </>
        ) : (
          <div>正在连接服务…</div>
        )}
      </div>
    </aside>
  );
}
