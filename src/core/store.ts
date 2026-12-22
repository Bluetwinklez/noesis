import { Database, type SqlDriver } from './db/driver';
import { PageBatchRepo } from './repos/page-batches';
import { AgentActivityRepo } from './repos/agent-activity';
import { LATEST_VERSION, migrate } from './db/migrations';
import { DatabaseRepo } from './repos/databases';
import { PageRepo, WorkspaceRepo } from './repos/pages';
import { AttachmentRepo, NotebookRepo, SemanticLinkRepo, SettingsRepo, SourceRepo } from './repos/research';
import { TaskRepo } from './repos/tasks';

export interface Repos {
  db: Database;
  workspaces: WorkspaceRepo;
  pages: PageRepo;
  databases: DatabaseRepo;
  tasks: TaskRepo;
  notebooks: NotebookRepo;
  sources: SourceRepo;
  attachments: AttachmentRepo;
  links: SemanticLinkRepo;
  settings: SettingsRepo;
  activity: AgentActivityRepo;
  pageBatches: PageBatchRepo;
}

export interface OpenStoreOptions {
  /**
   * Runs before pending migrations with the schema versions involved (from = 0 for a new database).
   * Used to take a safety backup of the database exactly as the previous version left it.
   */
  beforeMigrate?: (db: Database, versions: { from: number; to: number }) => Promise<void>;
}

export async function openStore(driver: SqlDriver, options: OpenStoreOptions = {}): Promise<Repos> {
  const db = new Database(driver);
  if (options.beforeMigrate) await options.beforeMigrate(db, { from: await schemaVersion(db), to: LATEST_VERSION });
  await migrate(db);
  return createRepos(db);
}

/** Highest applied migration, 0 when the database is new. */
export async function schemaVersion(db: Database): Promise<number> {
  try {
    return Number((await db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM schema_migrations'))?.v ?? 0);
  } catch {
    return 0;
  }
}

export function createRepos(db: Database): Repos {
  return {
    db,
    workspaces: new WorkspaceRepo(db),
    pages: new PageRepo(db),
    databases: new DatabaseRepo(db),
    tasks: new TaskRepo(db),
    notebooks: new NotebookRepo(db),
    sources: new SourceRepo(db),
    attachments: new AttachmentRepo(db),
    links: new SemanticLinkRepo(db),
    settings: new SettingsRepo(db),
    activity: new AgentActivityRepo(db),
    pageBatches: new PageBatchRepo(db),
  };
}
