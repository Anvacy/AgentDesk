import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { buildTurns, isRunning } from './timeline.js';
import Sidebar from './Sidebar.jsx';
import Chat from './Chat.jsx';
import Files from './Files.jsx';

const idFromHash = () => (window.location.hash.match(/^#\/s\/([a-f0-9]+)/) || [])[1] || null;

export default function App() {
  const [health, setHealth] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [activeId, setActiveId] = useState(idFromHash);
  const [events, setEvents] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [connection, setConnection] = useState('ok');
  const [files, setFiles] = useState([]);
  const [selectedPath, setSelectedPath] = useState(null);
  const [wide, setWide] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [attachments, setAttachments] = useState({}); // sessionId -> [paths] waiting for the next message
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);

  const notify = useCallback((message) => {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 6000);
  }, []);

  // ---- session list + health: light polling keeps other sessions' status fresh ----
  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await api.listSessions());
      setSessionsLoaded(true);
    } catch {
      // The connection banner (from the event stream) already tells the user.
    }
  }, []);

  useEffect(() => {
    refreshSessions();
    api.health().then(setHealth).catch(() => {});
    const timer = setInterval(refreshSessions, 3000);
    const healthTimer = setInterval(() => api.health().then(setHealth).catch(() => setHealth(null)), 15000);
    return () => {
      clearInterval(timer);
      clearInterval(healthTimer);
    };
  }, [refreshSessions]);

  // ---- the URL remembers which session is open ----
  useEffect(() => {
    const onHash = () => setActiveId(idFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const select = useCallback((id) => {
    window.location.hash = id ? `#/s/${id}` : '';
    setActiveId(id);
  }, []);

  // Open the most recent session when none (or a deleted one) is selected.
  useEffect(() => {
    if (!sessionsLoaded) return;
    if (activeId && !sessions.some((s) => s.id === activeId)) select(sessions[0]?.id || null);
    else if (!activeId && sessions.length) select(sessions[0].id);
  }, [sessionsLoaded, sessions, activeId, select]);

  const refreshFiles = useCallback(async (id) => {
    if (!id) return;
    try {
      const list = await api.listFiles(id);
      if (idFromHash() === id) setFiles(list);
    } catch {
      // ignore: next refresh will catch up
    }
  }, []);

  // ---- live timeline of the open session ----
  useEffect(() => {
    setEvents([]);
    setLoaded(false);
    setFiles([]);
    setSelectedPath(null);
    setConnection('ok');
    if (!activeId) return undefined;

    refreshFiles(activeId);
    let lastSeq = 0;
    let fileTimer = null;
    const source = new EventSource(api.eventsUrl(activeId));
    source.onmessage = (msg) => {
      const event = JSON.parse(msg.data);
      if (event.seq <= lastSeq) return; // replay after a reconnect
      lastSeq = event.seq;
      setEvents((prev) => [...prev, event]);
      // Files change while the agent works: refresh shortly after activity.
      clearTimeout(fileTimer);
      fileTimer = setTimeout(() => refreshFiles(activeId), 600);
      if (event.type.startsWith('turn_')) refreshSessions();
    };
    source.addEventListener('ready', () => {
      setLoaded(true);
      setConnection('ok');
    });
    source.onerror = () => setConnection('reconnecting'); // EventSource retries by itself
    return () => {
      source.close();
      clearTimeout(fileTimer);
    };
  }, [activeId, refreshFiles, refreshSessions]);

  const turns = useMemo(() => buildTurns(events), [events]);
  const running = isRunning(turns);
  const active = sessions.find((s) => s.id === activeId) || null;

  // Files touched by the latest finished turn get a "new" marker in the tree.
  const recentPaths = useMemo(() => {
    const last = [...turns].reverse().find((t) => t.end?.changedFiles?.length);
    return new Set((last?.end.changedFiles || []).filter((f) => f.change !== 'deleted').map((f) => f.path));
  }, [turns]);

  // ---- actions ----
  const createSession = async () => {
    try {
      const session = await api.createSession();
      await refreshSessions();
      select(session.id);
    } catch (err) {
      notify(err.message);
    }
  };

  const send = async (text, attached) => {
    if (!activeId) return false;
    setSending(true);
    try {
      await api.sendMessage(activeId, text, attached || []);
      setAttachments((prev) => ({ ...prev, [activeId]: [] }));
      refreshSessions();
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    } finally {
      setSending(false);
    }
  };

  const upload = async (list) => {
    if (!activeId) return;
    const id = activeId;
    setUploading(true);
    try {
      const saved = await api.upload(id, list);
      setAttachments((prev) => ({
        ...prev,
        [id]: [...new Set([...(prev[id] || []), ...saved.map((f) => f.path)])],
      }));
      refreshFiles(id);
    } catch (err) {
      notify(err.message);
    } finally {
      setUploading(false);
    }
  };

  const act = (fn) => async (...args) => {
    try {
      await fn(...args);
    } catch (err) {
      notify(err.message);
    }
  };

  const missing = health?.missingConfig || [];

  return (
    <div className="app">
      <Sidebar
        sessions={sessions}
        activeId={activeId}
        health={health}
        onSelect={select}
        onCreate={createSession}
        onRename={act(async (id, title) => { await api.renameSession(id, title); refreshSessions(); })}
        onDelete={act(async (id) => { await api.deleteSession(id); await refreshSessions(); })}
      />

      <div className="center-col">
        {health && (missing.length > 0 || !health.agent) && (
          <div className="banner">
            {missing.length > 0 && <>服务端缺少配置：{missing.join('、')}。请在 .env 中填写后重启容器。</>}
            {!health.agent && <> 未检测到 Agent CLI，任务将无法执行。</>}
          </div>
        )}
        {active ? (
          <Chat
            session={active}
            turns={turns}
            loaded={loaded}
            running={running}
            sending={sending}
            connection={connection}
            attachments={attachments[activeId] || []}
            uploading={uploading}
            onSend={send}
            onCancel={act(() => api.cancel(activeId))}
            onUpload={upload}
            onRemoveAttachment={(p) =>
              setAttachments((prev) => ({ ...prev, [activeId]: (prev[activeId] || []).filter((x) => x !== p) }))
            }
            onOpenFile={setSelectedPath}
          />
        ) : (
          <main className="chat">
            <div className="welcome standalone">
              <h2>AgentDesk · 云端助手工作台</h2>
              <p className="muted">
                {sessionsLoaded
                  ? '每个会话都有自己独立的工作区和上下文。新建一个会话，把工作交给助手。'
                  : '正在连接服务…'}
              </p>
              {sessionsLoaded && (
                <button className="btn primary" onClick={createSession}>
                  ＋ 新建会话
                </button>
              )}
            </div>
          </main>
        )}
      </div>

      {active && (
        <Files
          sessionId={activeId}
          files={files}
          selectedPath={selectedPath}
          recentPaths={recentPaths}
          wide={wide}
          onToggleWide={() => setWide(!wide)}
          onSelect={setSelectedPath}
          onRefresh={() => refreshFiles(activeId)}
          onDelete={act(async (p) => {
            if (running) throw new Error('助手正在工作，任务结束后再删除文件');
            await api.deleteFile(activeId, p);
            refreshFiles(activeId);
          })}
        />
      )}

      {toast && (
        <div className="toast" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
    </div>
  );
}
