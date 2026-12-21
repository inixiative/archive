const IMAGE = 'pgvector/pgvector:pg17';
/** A run that dies cannot remove its container, so the container ends by itself. */
const LIFETIME_SECONDS = 3_600;

const docker = (...args: string[]) => {
  const result = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (!result.success)
    throw new Error(
      `Tests need Docker, or ARCHIVE_TEST_DATABASE_URL: docker ${args[0]} failed: ${result.stderr.toString().trim()}`,
    );
  return result.stdout.toString().trim();
};

/**
 * A Postgres for this run alone, in memory, on a free port: never the server that holds this
 * machine's Archive, nor one another checkout's tests are using.
 */
export async function startThrowawayPostgres() {
  const id = docker(
    ...['run', '--detach', '--rm', '--label', 'inixiative.archive.tests'],
    ...['--publish', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data'],
    ...['--env', 'POSTGRES_USER=archive', '--env', 'POSTGRES_PASSWORD=archive'],
    ...['--entrypoint', 'timeout', IMAGE],
    // INT ends Postgres at once; TERM, the default, waits for every client to leave.
    ...['--signal=INT', String(LIFETIME_SECONDS), 'docker-entrypoint.sh', 'postgres'],
  );
  const remove = () => void Bun.spawnSync(['docker', 'rm', '--force', '--volumes', id]);
  try {
    const port = docker('port', id, '5432/tcp').split(':').at(-1);
    const url = `postgresql://archive:archive@127.0.0.1:${port}/archive_test`;
    await answering(url);
    return { url, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

/** The image starts a server for its init scripts first, on its socket only: TCP means ready. */
async function answering(url: string) {
  const server = new URL(url);
  server.pathname = '/postgres';
  const deadline = Date.now() + 60_000;
  while (true) {
    const sql = new Bun.SQL(server.href, { max: 1 });
    try {
      await sql`SELECT 1`;
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(250);
    } finally {
      await sql.close();
    }
  }
}
