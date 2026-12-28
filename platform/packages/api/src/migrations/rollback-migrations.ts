import type { DeployManifest } from '@void/deploy-core';
import type { ReadBudget } from '../cloudflare-read-budget.ts';
import { getDeployment, getProjectMigrationNames, getProjectResources } from '../db.ts';
import type { Db } from '../db.ts';
import type { Deployment, Project, Resource } from '../types.ts';
import {
  deployedDatabases,
  deployedMigrations,
  knownMigrations,
  usesExternalDatabase,
} from './database-migrations.ts';
import { readAppliedMigrations } from './remote-runner.ts';
import type { CloudflareCredentials } from './time-travel.ts';

type MigratedDeployment = Pick<Deployment, 'applied_migrations' | 'manifest'>;

/** What did this build have? The migrations that were applied while the deployment was live. */
function migrationHistory(deployment: MigratedDeployment | null): ReadonlyArray<string> {
  return JSON.parse(deployment?.applied_migrations ?? '[]') as Array<string>;
}

/** The D1 database with a deployment's migrations, if it has them in D1 and only one can be meant. */
function migrationDatabase(
  projectResources: ReadonlyArray<Resource>,
  deployment: MigratedDeployment,
): Resource | undefined {
  const deployed = deployedMigrations(deployment.manifest);
  const databases = deployedDatabases(projectResources, deployed);
  return databases.length === 1 && !usesExternalDatabase(deployed.dialect)
    ? databases[0]
    : undefined;
}

/**
 * Tells what the database of a deployment has now, reading each database once. The project's own
 * list is right for PostgreSQL and MySQL, and for the only D1 database until its first restore.
 * Any other D1 database has to be asked, and the list saved with it is what's left without an answer.
 */
function currentMigrationReader(
  db: Db,
  env: CloudflareCredentials,
  project: Pick<Project, 'id' | 'active_deployment_id'>,
  projectResources: ReadonlyArray<Resource>,
  budget?: ReadBudget,
): (deployment: MigratedDeployment) => Promise<ReadonlyArray<string>> {
  const severalDatabases = projectResources.filter(({ type }) => type === 'd1').length > 1;
  const lists = new Map<Resource | undefined, ReadonlyArray<string>>();
  const readProjectList = async (): Promise<ReadonlyArray<string>> => {
    const names = await getProjectMigrationNames(db, project.id);
    return names.length === 0 && project.active_deployment_id
      ? migrationHistory(await getDeployment(db, project.active_deployment_id))
      : names;
  };
  const read = async (database: Resource | undefined): Promise<ReadonlyArray<string>> => {
    const known = database && knownMigrations(database);
    if (!database || (!known && !severalDatabases)) {
      return readProjectList();
    }
    try {
      const applied = await readAppliedMigrations(env, database.cf_id, budget);
      return applied.map(({ name }) => name);
    } catch {
      return known ?? readProjectList();
    }
  };
  return async (deployment) => {
    const database = migrationDatabase(projectResources, deployment);
    const list = lists.get(database) ?? (await read(database));
    lists.set(database, list);
    return list;
  };
}

/** How the database differs from what a rollback target had. */
export type RollbackMigrations = Readonly<{
  /** The database has them, and the target was never live with them. A rollback doesn't undo them. */
  unreverted: ReadonlyArray<string>;
  /** The target may need them, and a restore took them out of the database. */
  missing: ReadonlyArray<string>;
}>;

export async function compareRollbackMigrations(
  db: Db,
  env: CloudflareCredentials,
  project: Pick<Project, 'id' | 'active_deployment_id'>,
  target: MigratedDeployment,
): Promise<RollbackMigrations> {
  const projectResources = await getProjectResources(db, project.id);
  const current = await currentMigrationReader(db, env, project, projectResources)(target);
  const history = migrationHistory(target);
  const { migrations } = JSON.parse(target.manifest ?? '{}') as Partial<DeployManifest>;
  // Only a restore takes migrations away. Every CLI sends `migrations` when the build has
  // migration files. An older one doesn't name them, so take the ones from the history.
  const database = migrationDatabase(projectResources, target);
  const needed =
    migrations && database && knownMigrations(database) ? (migrations.names ?? history) : [];
  return {
    unreverted: current.filter((name) => !history.includes(name)),
    missing: needed.filter((name) => !current.includes(name)),
  };
}

/**
 * The deployments as every CLI reads them before a rollback: it asks about the migrations that the
 * live deployment has and the target doesn't. So the live one gets what the databases have now.
 * With several databases, each other one also gets what its own database lacks, which leaves the
 * difference for that database. The saved history doesn't change.
 */
export async function withCurrentMigrations<Row extends MigratedDeployment & { id: string }>(
  db: Db,
  env: CloudflareCredentials,
  project: Pick<Project, 'id' | 'active_deployment_id'>,
  deployments: ReadonlyArray<Row>,
  budget: ReadBudget,
): Promise<ReadonlyArray<Row>> {
  const projectResources = await getProjectResources(db, project.id);
  const readCurrent = currentMigrationReader(db, env, project, projectResources, budget);
  const lists: Array<ReadonlyArray<string>> = [];
  for (const deployment of deployments) {
    lists.push(await readCurrent(deployment));
  }
  const all = [...new Set(lists.flat())];
  return deployments.map((deployment, index) => {
    if (deployment.id === project.active_deployment_id) {
      return { ...deployment, applied_migrations: JSON.stringify(all) };
    }
    const elsewhere = all.filter((name) => !lists[index].includes(name));
    return elsewhere.length === 0
      ? deployment
      : {
          ...deployment,
          applied_migrations: JSON.stringify([
            ...new Set([...migrationHistory(deployment), ...elsewhere]),
          ]),
        };
  });
}
