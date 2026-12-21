import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import * as path from 'node:path';

export const readJsonFile = <T>(filePath: string, fallback: T): T => {
  try {
    if (!existsSync(filePath)) {
      return fallback;
    }
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed as T;
  } catch {
    return fallback;
  }
};

export const writeJsonFile = (filePath: string, value: unknown): void => {
  const dir = path.dirname(filePath);
  mkdirSync(dir, {recursive: true});
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  renameSync(tmp, filePath);
};
