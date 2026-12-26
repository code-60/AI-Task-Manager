import type { ReviewData } from '../shared/reviews';
import type { JSONContent } from '@tiptap/core';

export const colors = [
  { value: 'clay', name: 'Терракота' },
  { value: 'sage', name: 'Шалфей' },
  { value: 'iris', name: 'Ирис' },
  { value: 'ocean', name: 'Океан' },
  { value: 'sand', name: 'Песок' },
] as const;

export type ProjectColor = (typeof colors)[number]['value'];

export interface ProjectFields {
  name: string;
  reviewers?: string[];
  attachmentDirectories?: string[];
  autoArchiveDays?: number | null;
  pausedUntil?: string | null;
  heavyLock?: string | null;
  description: string;
  color: ProjectColor;
  codeDirectory?: string | null;
  designFile?: string | null;
  agent?: ProjectAgent | null;
}

export type AgentProvider = 'codex' | 'claude';

export interface ProjectAgent {
  provider: AgentProvider;
  codeDirectory?: string;
}

export const agentNames = { codex: 'Codex', claude: 'Claude Code', mcp: 'Из чата через MCP' } as const;
export const agentStates = {
  queued: 'В очереди',
  running: 'Агент работает',
  succeeded: 'Агент завершил',
  failed: 'Ошибка агента',
  cancelled: 'Запуск остановлен',
} as const;

export type AgentState = keyof typeof agentStates;

export interface AgentRun {
  id: string;
  provider: AgentProvider | 'mcp';
  state: AgentState;
  message: string;
  workspace: string | null;
}

export interface Project extends ProjectFields {
  id: string;
  total: number;
  completed: number;
}

export interface Attachment {
  private: boolean;
  sha256: string;
  id: string;
  filename: string;
  mime: string;
  size: number;
  caption: string;
}

export const stateLabels = { free: 'Свободна', doing: 'Делаю', waiting: 'Жду' } as const;

export const priorityLabels = {low:'Низкая',normal:'Обычная',high:'Высокая',urgent:'Срочно'};
export interface Work {
  priority: keyof typeof priorityLabels;
  notBefore: string | null;
  figTask: string;
  assignee: string;
  state: keyof typeof stateLabels;
  now: string;
  next: string;
  wait: { type: 'date' | 'person' | 'owner' | 'task' | 'release'; target: string; asked: boolean } | null;
}

export interface TaskSummary extends Work {
  number: string;
  version: number;
  stateSince: number | null;
  ready: boolean;
  ownerPending: boolean;
  id: string;
  title: string;
  tags: string[];
  columnId: string;
  createdAt: number | null;
  updatedAt: number | null;
  attachmentCount: number;
  photoId: string | null;
  agentState?: AgentState | null;
}

export interface Task extends Omit<TaskSummary, 'attachmentCount' | 'photoId'> {
  projectId: string;
  archivedAt: number | null;
  review: ReviewData;
  idea: {id:string;title:string} | null;
  entries: Entry[];
  history: Change[];
  description: string;
  attachments: Attachment[];
  agentRun: AgentRun | null;
}

export interface SearchResult extends TaskSummary { snippet: string }
export interface Entry {
  id: string;
  author: string | null;
  createdAt: number;
  text: string;
  obsolete: number;
}
export interface Change {
  id: string;
  author: string | null;
  createdAt: number;
  action: string;
  previousDescription: string | null;
}

export interface ArchivedTask {
  number: string;
  id: string;
  title: string;
  columnName: string;
  archivedAt: number;
}

export interface Column {
  id: string;
  name: string;
  done: 0 | 1;
  isPlanning: 0 | 1;
  total: number;
  tasks: TaskSummary[];
}

export interface Board {
  revision: string;
  assignees: string[];
  tags: string[];
  project: Omit<Project, 'total' | 'completed'>;
  columns: Column[];
}

export interface NoteSummary {
  id: string;
  title: string;
  excerpt: string;
  updatedAt: number;
}

export type NoteFile = Pick<Attachment, 'id' | 'filename' | 'mime' | 'size'>;

export interface Note extends NoteSummary {
  content: JSONContent;
  attachments: NoteFile[];
}

export class VersionConflict extends Error {
  task: Task;
  constructor(task: Task) {
    super('Карточку уже изменили. Ваш черновик сохранён в этом окне.');
    this.task = task;
  }
}

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`/api${path}`, init);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    if (response.status === 409 && data?.task) throw new VersionConflict(data.task);
    throw new Error(data?.error ?? 'Не удалось связаться с приложением.');
  }
  return response;
}

export async function get<T>(path: string): Promise<T> {
  return (await request(path)).json();
}

export async function save<T>(path: string, method: 'POST' | 'PATCH', value: object): Promise<T> {
  return (await request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  })).json();
}

export async function saveTask(
  taskId: string | undefined,
  fields: Pick<Task, 'title' | 'description' | 'columnId'> & Work & { tags?: string[]; version?: number; author?: string; review?: ReviewData; figTask?:string; privateFiles?:number[] },
  files: File[],
): Promise<Task> {
  const path = taskId ? `/tasks/${taskId}` : `/columns/${fields.columnId}/tasks`;
  const method = taskId ? 'PATCH' : 'POST';
  if (!files.length) return save<Task>(path, method, fields);

  const body = new FormData();
  body.append('details', JSON.stringify(fields));
  for (const file of files) body.append('files', file);
  return (await request(path, { method, body })).json();
}

export async function removeAttachment(id: string, version: number, author: string) {
  await request(`/attachments/${id}`, { method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({version,author}) });
}

export async function removeProject(id: string) {
  await request(`/projects/${id}`, { method: 'DELETE' });
}

export async function chooseCodeDirectory(purpose: 'folder' | 'attachments' = 'folder'): Promise<string | null> {
  const result = await save<{ codeDirectory: string | null }>('/project-agent/folder', 'POST', {purpose});
  return result.codeDirectory;
}

export async function chooseDesignFile(): Promise<string | null> {
  const result = await save<{ designFile: string | null }>('/project-design/file', 'POST', {});
  return result.designFile;
}

export async function openProjectDesign(id: string) {
  await request(`/projects/${id}/design/open`, { method: 'POST' });
}

export function stopTaskAgent(id: string) {
  return save<Task>(`/tasks/${id}/agent/stop`, 'POST', {});
}

export async function saveNote(
  projectId: string,
  id: string,
  creating: boolean,
  fields: Pick<Note, 'title' | 'content'>,
  attachments: { id: string; file: File }[],
): Promise<Note> {
  const path = `/projects/${projectId}/notes${creating ? '' : `/${id}`}`;
  const method = creating ? 'POST' : 'PATCH';
  const details = { id, ...fields, attachmentIds: attachments.map(({ id }) => id) };
  if (!attachments.length) return save<Note>(path, method, details);

  const body = new FormData();
  body.append('details', JSON.stringify(details));
  for (const { file } of attachments) body.append('files', file);
  return (await request(path, { method, body })).json();
}

export async function removeNote(projectId: string, id: string) {
  await request(`/projects/${projectId}/notes/${id}`, { method: 'DELETE' });
}

export async function setTaskArchived(id: string, archived: boolean, version?:number, author?:string) {
  await request(`/tasks/${id}/archive`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived,version,author }),
  });
}

export async function exportMarkdown(taskId: string) {
  return (await request(`/tasks/${taskId}/export/markdown`)).text();
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Не удалось выполнить действие.';
}
