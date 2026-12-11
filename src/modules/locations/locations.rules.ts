import type { LocationLevelName } from './locations.validator';

/**
 * Which level may sit under which. Division is optional: a District may sit under a Division or
 * directly under a State. Everything else is strictly one step down.
 */
export const PARENT_LEVELS: Record<LocationLevelName, readonly (LocationLevelName | null)[]> = {
  STATE: [null],
  DIVISION: ['STATE'],
  DISTRICT: ['STATE', 'DIVISION'],
  TALUKA: ['DISTRICT'],
  VILLAGE: ['TALUKA'],
};

/** The levels a new child of `parent` may have (top level when parent is null). */
export function childLevels(parent: LocationLevelName | null): LocationLevelName[] {
  return (Object.keys(PARENT_LEVELS) as LocationLevelName[]).filter((l) => PARENT_LEVELS[l].includes(parent));
}

export const LEVEL_LABEL: Record<LocationLevelName, string> = {
  STATE: 'State',
  DIVISION: 'Division',
  DISTRICT: 'District',
  TALUKA: 'Taluka',
  VILLAGE: 'Village',
};
