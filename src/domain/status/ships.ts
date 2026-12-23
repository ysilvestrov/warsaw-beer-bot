// What reaches production: deploy/rsync-filter restated for the running bot, which cannot read the
// filter once it runs from an image. ships.test.ts compares the two.
export const SHIPPED_FILES: readonly string[] = ['package.json', 'package-lock.json', 'tsconfig.json'];
export const SHIPPED_DIRS: readonly string[] = ['src', 'scripts', 'deploy'];

export const shipsToProduction = (path: string): boolean =>
  SHIPPED_FILES.includes(path) || SHIPPED_DIRS.some((d) => path.startsWith(`${d}/`));
