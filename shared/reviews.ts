export const kinds = { task: 'Задача', feature: 'Функция', bug: 'Ошибка', release: 'Выпуск' };
export const platforms = { '': 'Общая', server: 'Сервер', mac: 'Mac', windows: 'Windows', iphone: 'iPhone', android: 'Android' };
export const stages = { new: 'Не начато', written: 'Написано', built: 'Собрано', verified: 'Проверено' };
export const results = { untested: 'Не проверено', passed: 'Прошло', failed: 'Не прошло' };

export interface Check {
  id: string;
  text: string;
  result: keyof typeof results;
  reason: string;
  data: string;
  buildVersion: string;
  tester: string;
  checkedAt: number | null;
  screenshot: string;
  before: string;
  after: string;
  steps: string;
  expected: string;
  actual: string;
  bug: string;
}

export const emptyCheck: Check = {
  id: '', text: '', result: 'untested', reason: '', data: '', buildVersion: '', tester: '',
  checkedAt: null, screenshot: '', before: '', after: '', steps: '', expected: '', actual: '', bug: '',
};

interface RecordInfo {
  id: string;
  author: string | null;
  createdAt: number;
}

export interface Statement extends RecordInfo {
  text: string;
  source?: 'chat';
  supersededAt: number | null;
}

export interface Question extends RecordInfo {
  text: string;
  options: string[];
  answers: Statement[];
}

interface Snapshot extends RecordInfo {
  supersededAt: number | null;
  commit: string;
  buildVersion: string;
  hashes: string[];
}

interface Installation extends Snapshot {
  where: string;
  previous: string;
  rollback: string;
  tasks: string[];
}

interface Decision extends Snapshot {
  result: 'accepted' | 'returned';
  reason: string;
}

interface Progress {
  platform: keyof typeof platforms;
  stage: keyof typeof stages;
  buildVersion: string;
  commit: string;
}

export interface ReviewData extends Progress {
  kind: keyof typeof kinds;
  parent: string;
  derivedFrom: string;
  duplicateOf: string;
  children: (Progress & { number: string; title: string })[];
  checks: Check[];
  where: string;
  previous: string;
  rollback: string;
  tasks: string[];
  installed: boolean;
  installedAt: number | null;
  installations: Installation[];
  decisions: Decision[];
  questions: Question[];
  words: Statement[];
}

export const emptyReview: ReviewData = {
  kind: 'task', platform: '', stage: 'new', buildVersion: '', commit: '', parent: '', derivedFrom: '',
  duplicateOf: '', children: [], checks: [], where: '', previous: '', rollback: '', tasks: [],
  installed: false, installedAt: null, installations: [], decisions: [], questions: [], words: [],
};
