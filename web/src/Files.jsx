import { useEffect, useMemo, useState } from 'react';
import Markdown from './Markdown.jsx';
import { api } from './api.js';
import { formatSize } from './timeline.js';

const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);
const HTML = new Set(['html', 'htm']);
const TABLE = new Set(['csv', 'tsv']);
const BINARY = new Set(['pdf', 'zip', 'gz', 'tar', 'xlsx', 'xls', 'docx', 'doc', 'pptx', 'ppt', 'exe', 'bin', 'woff', 'woff2', 'ttf', 'mp3', 'mp4', 'mov', 'sqlite', 'db', 'pyc']);
const MAX_TEXT = 400_000;

const extOf = (p) => (p.includes('.') ? p.split('.').pop().toLowerCase() : '');
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');

function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; if (rows.length > 300) break; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function TextPreview({ sessionId, file, mode }) {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    let alive = true;
    setState({ loading: true });
    fetch(api.rawUrl(sessionId, file.path))
      .then(async (res) => {
        if (!res.ok) throw new Error(res.status === 404 ? '文件不存在（可能已被删除或移动）' : `读取失败（HTTP ${res.status}）`);
        const text = await res.text();
        if (alive) setState({ text });
      })
      .catch((err) => alive && setState({ error: err.message }));
    return () => { alive = false; };
    // mtime in deps: re-fetch when the agent rewrites the file.
  }, [sessionId, file.path, file.mtime]);

  if (state.loading) return <div className="muted center">加载中…</div>;
  if (state.error) return <div className="muted center">{state.error}</div>;
  const truncated = state.text.length > MAX_TEXT;
  const text = truncated ? state.text.slice(0, MAX_TEXT) : state.text;
  if (text.includes('\u0000')) return <div className="muted center">这是二进制文件，无法预览，请下载查看。</div>;

  let body;
  if (mode === 'markdown') {
    body = <Markdown text={text} assetBase={`${api.rawUrl(sessionId, dirOf(file.path) + 'x').slice(0, -1)}`} />;
  } else if (mode === 'table') {
    const rows = parseDelimited(text, extOf(file.path) === 'tsv' ? '\t' : ',');
    const [head, ...rest] = rows;
    body = (
      <div className="table-wrap">
        <table>
          <thead><tr>{(head || []).map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
          <tbody>
            {rest.slice(0, 200).map((r, i) => (
              <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>
            ))}
          </tbody>
        </table>
        {rest.length > 200 && <div className="muted center">仅显示前 200 行，完整内容请下载。</div>}
      </div>
    );
  } else {
    body = <pre className="code">{text}</pre>;
  }
  return (
    <>
      {body}
      {truncated && <div className="muted center">文件较大，仅显示前 {formatSize(MAX_TEXT)}。</div>}
    </>
  );
}

function Preview({ sessionId, file, onBack, wide, onToggleWide }) {
  const ext = extOf(file.path);
  const kind = IMAGE.has(ext) ? 'image' : HTML.has(ext) ? 'html' : ext === 'md' || ext === 'markdown' ? 'markdown' : TABLE.has(ext) ? 'table' : BINARY.has(ext) ? 'binary' : 'text';
  const [showSource, setShowSource] = useState(false);
  useEffect(() => setShowSource(false), [file.path]);
  const raw = api.rawUrl(sessionId, file.path);
  const canToggle = kind === 'html' || kind === 'markdown' || kind === 'table';

  return (
    <div className="preview">
      <div className="preview-head">
        <button className="btn small" onClick={onBack}>← 文件列表</button>
        <div className="preview-name" title={file.path}>{file.path}</div>
        {canToggle && (
          <button className="btn small" onClick={() => setShowSource(!showSource)}>
            {showSource ? '预览' : '源码'}
          </button>
        )}
        <button className="btn small" onClick={onToggleWide}>{wide ? '收窄' : '放大'}</button>
        {kind === 'html' && <a className="btn small" href={raw} target="_blank" rel="noreferrer">新窗口打开</a>}
        <a className="btn small primary" href={api.downloadUrl(sessionId, file.path)}>下载</a>
      </div>
      <div className="preview-body">
        {kind === 'image' && <img className="preview-img" src={`${raw}?v=${file.mtime}`} alt={file.path} />}
        {kind === 'html' && !showSource && (
          <iframe
            key={file.mtime}
            className="preview-frame"
            title={file.path}
            src={raw}
            sandbox="allow-scripts allow-forms allow-modals"
          />
        )}
        {kind === 'binary' && (
          <div className="muted center">
            {ext.toUpperCase()} 文件（{formatSize(file.size)}）无法在线预览，请点击右上角“下载”。
          </div>
        )}
        {(kind === 'text' || kind === 'markdown' || kind === 'table' || (kind === 'html' && showSource)) && (
          <TextPreview sessionId={sessionId} file={file} mode={showSource || kind === 'html' ? 'text' : kind} />
        )}
      </div>
    </div>
  );
}

function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push({ ...f, name: parts[parts.length - 1] });
  }
  return root;
}

function Tree({ node, prefix, depth, collapsed, toggle, onOpen, onDelete, recent }) {
  return (
    <>
      {[...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, child]) => {
        const full = prefix + name + '/';
        const closed = collapsed.has(full);
        return (
          <div key={full}>
            <div className="tree-row dir" style={{ paddingLeft: 10 + depth * 14 }} onClick={() => toggle(full)}>
              <span className="caret">{closed ? '▸' : '▾'}</span> 📁 {name}
            </div>
            {!closed && (
              <Tree node={child} prefix={full} depth={depth + 1} collapsed={collapsed} toggle={toggle} onOpen={onOpen} onDelete={onDelete} recent={recent} />
            )}
          </div>
        );
      })}
      {node.files.map((f) => (
        <div key={f.path} className="tree-row file" style={{ paddingLeft: 10 + depth * 14 }} onClick={() => onOpen(f.path)} title={f.path}>
          <span className="file-name">📄 {f.name}</span>
          {recent.has(f.path) && <span className="new-tag">新</span>}
          <span className="file-size">{formatSize(f.size)}</span>
          <button className="icon-btn row-del" title="删除文件" onClick={(e) => { e.stopPropagation(); onDelete(f.path); }}>
            ×
          </button>
        </div>
      ))}
    </>
  );
}

export default function Files({ sessionId, files, selectedPath, recentPaths, wide, onToggleWide, onSelect, onDelete, onRefresh }) {
  const [collapsed, setCollapsed] = useState(new Set());
  const tree = useMemo(() => buildTree(files), [files]);
  const selected = selectedPath ? files.find((f) => f.path === selectedPath) : null;
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);

  const toggle = (dir) => {
    const next = new Set(collapsed);
    if (next.has(dir)) next.delete(dir);
    else next.add(dir);
    setCollapsed(next);
  };

  if (selectedPath && selected) {
    return (
      <aside className={`files ${wide ? 'wide' : ''}`}>
        <Preview sessionId={sessionId} file={selected} onBack={() => onSelect(null)} wide={wide} onToggleWide={onToggleWide} />
      </aside>
    );
  }

  return (
    <aside className={`files ${wide ? 'wide' : ''}`}>
      <div className="files-head">
        <div>
          <div className="files-title">工作区文件</div>
          <div className="muted small">{files.length} 个文件 · {formatSize(totalSize)}</div>
        </div>
        <div className="files-actions">
          <button className="btn small" onClick={onRefresh} title="刷新">⟳</button>
          <a className={`btn small ${files.length ? '' : 'disabled'}`} href={files.length ? api.archiveUrl(sessionId) : undefined}>
            打包下载
          </a>
        </div>
      </div>
      <div className="tree">
        {selectedPath && !selected && <div className="muted center">文件 {selectedPath} 不存在（可能已被删除或移动）。</div>}
        {files.length === 0 ? (
          <div className="muted center">
            工作区还是空的。
            <br />
            上传的材料和助手产出的成果都会出现在这里。
          </div>
        ) : (
          <Tree node={tree} prefix="" depth={0} collapsed={collapsed} toggle={toggle} onOpen={onSelect} onDelete={onDelete} recent={recentPaths} />
        )}
      </div>
    </aside>
  );
}
