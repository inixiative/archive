import { plugin } from 'bun';

/** Preloaded into a process: importing the database client fails, as it does before `prisma generate`. */
plugin({
  name: 'no-prisma',
  setup(build) {
    build.module('@prisma/client', () => {
      throw new Error('@prisma/client was imported');
    });
  },
});
