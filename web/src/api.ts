import type {
  Answer, Artifact, Attachment, Board, DocumentBody, MessageDetail, SendResult, TaskDetail,
} from '../../shared/types';

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try { msg = (JSON.parse(text) as { error?: string }).error ?? text; } catch { /* plain text */ }
    throw new Error(msg || `${res.status}`);
  }
  return res.json() as Promise<T>;
}

const post = <T,>(path: string, body: unknown) => call<T>(path, { method: 'POST', body: JSON.stringify(body) });

/** multipart, so no JSON Content-Type: the browser sets the boundary. */
async function upload<T>(path: string, form: FormData): Promise<T> {
  const res = await fetch(path, { method: 'POST', body: form });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  if (!res.ok) throw new Error((json as { error?: string } | null)?.error ?? (text || `${res.status}`));
  return json as T;
}

export const getBoard = () => call<Board>('/api/board');
export const getArtifacts = () => call<{ artifacts: Artifact[] }>('/api/artifacts');
export async function deleteArtifact(a: Artifact): Promise<void> {
  const res = await fetch(a.file ? `/api/attachments/${a.file.id}` : `/api/tasks/${a.issueId}/documents/${encodeURIComponent(a.key)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
}
export const getTask = (id: string) => call<TaskDetail>(`/api/tasks/${id}`);
export const getMessage = (id: string) => call<MessageDetail>(`/api/messages/${id}`);
export const getDocument = (id: string, key: string) => call<DocumentBody>(`/api/tasks/${id}/documents/${encodeURIComponent(key)}`);

export const postComment = (id: string, body: string, attachmentIds?: string[], toAgentIds?: string[]) =>
  post<Asked>(`/api/tasks/${id}/comments`, { body, attachmentIds, toAgentIds });

export const uploadFiles = (id: string, files: File[]) => {
  const form = new FormData();
  for (const f of files) form.append('file', f, f.name);
  return upload<{ attachments: Attachment[] }>(`/api/tasks/${id}/attachments`, form);
};

/** A comment with files: upload them to the ticket, then bind them. */
export async function postWithFiles(id: string, body: string, files: File[], toAgentIds?: string[]) {
  const ids = files.length ? (await uploadFiles(id, files)).attachments.map((a) => a.id) : [];
  const text = body.trim() || `Attached ${files.length === 1 ? 'a file' : `${files.length} files`}: ${files.map((f) => f.name).join(', ')}`;
  return postComment(id, text, ids, toAgentIds);
}

/** The tickets opened for agents tagged on one they do not own. */
export type Asked = { asked?: { name: string; identifier: string }[] };
/** What to say about them, or null when no one was tagged. */
export const askedLine = (r: Asked) => (r.asked?.length ? `${r.asked.map((a) => `${a.name} was asked in ${a.identifier}`).join('; ')}.` : null);

export type ChatKind = 'message' | 'task' | 'artifact';
/** A new ticket assigned to the agent: a message, a task, or a request for a document. */
export const startChat = (agentId: string, body: string, files: File[] = [], kind: ChatKind = 'message') => {
  const form = new FormData();
  form.append('agentId', agentId);
  form.append('body', body);
  form.append('kind', kind);
  for (const f of files) form.append('file', f, f.name);
  return upload<{ id: string; identifier: string | null } & Asked>('/api/chats', form);
};

export const dismiss = (id: string, reason: string) => post<unknown>(`/api/tasks/${id}/dismiss`, { reason });
export const setAction = (id: string, name: string, on: boolean) => post<unknown>(`/api/tasks/${id}/actions`, { name, on });
export const markDone = (id: string, note: string) => post<unknown>(`/api/tasks/${id}/done`, { note });
export const respond = (id: string, iid: string, answers: Answer[]) => post<unknown>(`/api/tasks/${id}/interactions/${iid}/respond`, { answers });
export const accept = (id: string, iid: string) => post<unknown>(`/api/tasks/${id}/interactions/${iid}/accept`, {});
export const reject = (id: string, iid: string, reason?: string) => post<unknown>(`/api/tasks/${id}/interactions/${iid}/reject`, { reason });
export const sendMessage = (id: string, body: { kind: 'draft' | 'own'; text: string; draftRevision?: number }) =>
  post<SendResult>(`/api/messages/${id}/send`, body);
export const setPin = (id: string, pinned: boolean) => post<{ pins: string[] }>('/api/pins', { id, pinned });
