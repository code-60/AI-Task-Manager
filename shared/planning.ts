export const ideaStatuses = {
  discussion: 'Обсуждается',
  deferred: 'Отложено',
  rejected: 'Отказ',
} as const;

export const resources = {
  windows: 'Windows-машина',
  test: 'Тестовый сервер',
  public: 'Публичный сервер',
} as const;

export type Resource = keyof typeof resources;
export type IdeaStatus = keyof typeof ideaStatuses;

export interface Idea {
  id: string;
  version: number;
  title: string;
  description: string;
  status: IdeaStatus;
  reason: string;
  updatedAt: number;
  tasks: Array<{ id: string; number: string; title: string; columnName: string; done: boolean; archived: boolean }>;
}

export interface Allocation {
  id: string;
  resource: Resource;
  session: string;
  reason: string;
  createdAt: number;
  acquiredAt: number | null;
}

export interface Plan {
  ideas: Idea[];
  queue: Allocation[];
  heavy: {
    state: 'unconfigured' | 'unavailable' | 'free' | 'held';
    session?: string;
    reason?: string;
    since?: number;
  };
  createdTaskId?: string;
}

export interface BackupStatus {
  state: 'pending' | 'running' | 'ok' | 'error';
  verifiedAt?: number;
  files?: number;
}
