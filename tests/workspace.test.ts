import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const workspaceDirs = ['packages', 'services', 'simulators', 'apps'];

interface PackageJson {
  name?: string;
  private?: boolean;
  scripts?: Record<string, string>;
}

const packages = workspaceDirs.flatMap((dir) =>
  readdirSync(join(root, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, dir, entry.name, 'package.json'))
    .filter((file) => existsSync(file))
    .map((file) => ({ file, pkg: JSON.parse(readFileSync(file, 'utf8')) as PackageJson })),
);

describe('workspace packages', () => {
  it('finds at least one package', () => {
    expect(packages.length).toBeGreaterThan(0);
  });

  it.each(packages.map(({ file, pkg }) => [pkg.name ?? file, pkg] as const))(
    '%s uses the @ph scope, is private and has build and typecheck scripts',
    (_name, pkg) => {
      expect(pkg.name).toMatch(/^@ph\/[a-z0-9-]+$/);
      expect(pkg.private).toBe(true);
      expect(pkg.scripts?.build).toBeDefined();
      expect(pkg.scripts?.typecheck).toBeDefined();
    },
  );
});
