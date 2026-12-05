import { useEffect, useState, type MouseEvent } from 'react';
import { ArrowLeft, ArrowUpRight, FolderOpen, Layers2, Plus } from 'lucide-react';
import { errorMessage, get, type Project } from './api';
import { BoardScreen } from './board';
import { ProjectEditor } from './project-editor';
import { ErrorMessage, ProjectGlyph } from './shared';

function projectInPath() {
  return /^\/projects\/([\w-]+)\/?$/.exec(window.location.pathname)?.[1] ?? null;
}

export function App() {
  const [projectId, setProjectId] = useState(projectInPath);

  useEffect(() => {
    const locate = () => setProjectId(projectInPath());
    window.addEventListener('popstate', locate);
    return () => window.removeEventListener('popstate', locate);
  }, []);

  function openProject(id: string | null, event?: MouseEvent<HTMLAnchorElement>) {
    if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
    event?.preventDefault();
    const path = id ? `/projects/${id}` : '/';
    if (window.location.pathname !== path) window.history.pushState(null, '', path);
    setProjectId(id);
    window.scrollTo(0, 0);
  }

  function projectDeleted() {
    window.history.replaceState(null, '', '/');
    setProjectId(null);
    window.scrollTo(0, 0);
  }

  return (
    <>
      <header className="app-header">
        <div className="header-inner">
          <a className="brand" href="/" onClick={(event) => openProject(null, event)}>
            <span className="brand-mark"><Layers2 size={20} aria-hidden="true" /></span>
            <span>AI Task Manager</span>
          </a>
          {projectId && (
            <a className="back-link" href="/" onClick={(event) => openProject(null, event)}>
              <ArrowLeft size={16} /> Все проекты
            </a>
          )}
        </div>
      </header>
      {projectId
        ? <BoardScreen key={projectId} id={projectId} onProjectDeleted={projectDeleted} />
        : <ProjectsScreen openProject={openProject} />}
    </>
  );
}

function ProjectsScreen({ openProject }: {
  openProject: (id: string, event?: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const [projects, setProjects] = useState<Project[]>();
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let current = true;
    get<Project[]>('/projects')
      .then((list) => { if (current) setProjects(list); })
      .catch((reason) => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, []);

  return (
    <main className="workspace projects-page">
      <div className="page-heading">
        <h1>Мои проекты</h1>
        {!!projects?.length && (
          <button className="button primary" onClick={() => setCreating(true)}><Plus size={18} /> Новый проект</button>
        )}
      </div>
      <ErrorMessage text={error} />
      {!projects && !error && <p className="loading" role="status">Загрузка проектов…</p>}
      {projects?.length === 0 && (
        <section className="empty-projects">
          <div className="empty-symbol"><FolderOpen size={33} strokeWidth={1.6} aria-hidden="true" /></div>
          <h2>Здесь будут ваши проекты</h2>
          <button className="button primary" onClick={() => setCreating(true)}><Plus size={18} /> Создать первый проект</button>
        </section>
      )}
      {!!projects?.length && (
        <div className="project-grid">
          {projects.map((project) => {
            const percent = project.total ? (project.completed / project.total) * 100 : 0;
            return (
              <a key={project.id} className={`project-card tone-${project.color}`} href={`/projects/${project.id}`} onClick={(event) => openProject(project.id, event)}>
                <div className="project-cover">
                  <ProjectGlyph color={project.color} />
                  <ArrowUpRight className="project-link-icon" size={20} aria-hidden="true" />
                </div>
                <div className="project-card-body">
                  <h2>{project.name}</h2>
                  {project.description && <p className="project-description">{project.description}</p>}
                  <div className="project-progress">
                    <span>{project.total ? `Готово ${project.completed} из ${project.total}` : 'Пока нет задач'}</span>
                    {project.total > 0 && <span>{Math.round(percent)}%</span>}
                  </div>
                  <progress value={percent} max={100} aria-label={`Выполнение проекта «${project.name}»`} />
                </div>
              </a>
            );
          })}
        </div>
      )}
      {creating && <ProjectEditor onClose={() => setCreating(false)} onSaved={(project) => openProject(project.id)} />}
    </main>
  );
}
