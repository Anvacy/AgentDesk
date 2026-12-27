async function request(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body instanceof FormData || body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('无法连接到服务器，请确认服务仍在运行');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON response
  }
  if (!res.ok) throw new Error(data?.error || `请求失败（HTTP ${res.status}）`);
  return data;
}

const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

export const api = {
  health: () => request('GET', '/api/health'),
  listSessions: () => request('GET', '/api/sessions'),
  createSession: (title) => request('POST', '/api/sessions', { title }),
  renameSession: (id, title) => request('PATCH', `/api/sessions/${id}`, { title }),
  deleteSession: (id) => request('DELETE', `/api/sessions/${id}`),
  sendMessage: (id, text, attachments) => request('POST', `/api/sessions/${id}/messages`, { text, attachments }),
  cancel: (id) => request('POST', `/api/sessions/${id}/cancel`, {}),
  listFiles: (id) => request('GET', `/api/sessions/${id}/files`),
  upload: (id, files) => {
    const form = new FormData();
    for (const f of files) form.append('files', f);
    return request('POST', `/api/sessions/${id}/files`, form);
  },
  deleteFile: (id, path) => request('DELETE', `/api/sessions/${id}/raw/${enc(path)}`),
  rawUrl: (id, path) => `/api/sessions/${id}/raw/${enc(path)}`,
  downloadUrl: (id, path) => `/api/sessions/${id}/raw/${enc(path)}?download=1`,
  archiveUrl: (id) => `/api/sessions/${id}/archive`,
  eventsUrl: (id) => `/api/sessions/${id}/events`,
};
