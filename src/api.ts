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
  description: string;
  color: ProjectColor;
}

export interface Project extends ProjectFields {
  id: string;
  total: number;
  completed: number;
}

export interface Attachment {
  id: string;
  filename: string;
  mime: string;
  size: number;
  caption: string;
}

export interface TaskSummary {
  id: string;
  title: string;
  columnId: string;
  attachmentCount: number;
}

export interface Task extends Omit<TaskSummary, 'attachmentCount'> {
  description: string;
  attachments: Attachment[];
}

export interface ArchivedTask {
  id: string;
  title: string;
  columnName: string;
  archivedAt: number;
}

export interface Column {
  id: string;
  name: string;
  done: 0 | 1;
  tasks: TaskSummary[];
}

export interface Board {
  project: Omit<Project, 'total' | 'completed'>;
  columns: Column[];
}

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`/api${path}`, init);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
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
  fields: Pick<Task, 'title' | 'description' | 'columnId'>,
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

export async function removeAttachment(id: string) {
  await request(`/attachments/${id}`, { method: 'DELETE' });
}

export async function removeProject(id: string) {
  await request(`/projects/${id}`, { method: 'DELETE' });
}

export async function setTaskArchived(id: string, archived: boolean) {
  await request(`/tasks/${id}/archive`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived }),
  });
}

export async function exportMarkdown(taskId: string) {
  return (await request(`/tasks/${taskId}/export/markdown`)).text();
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Не удалось выполнить действие.';
}
