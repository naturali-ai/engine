/** Which types each action is checked on, read from the registry's entries. */
import {
  BUILT_IN_SRN_TYPES,
  findSrnType,
  listSrnTypes,
  type SrnTypeDefinition,
  WHOLE_ROOT,
} from './srnRegistry';

const typesWhere = (args: {
  root: string;
  holds: (definition: SrnTypeDefinition) => boolean;
}): string[] => {
  return listSrnTypes()
    .filter((type) => {
      const definition = findSrnType(type);
      return definition !== undefined && args.holds(definition);
    })
    .map((type) => {
      return type === args.root ? WHOLE_ROOT : type;
    });
};

/** The types a project checks a module's actions on, built-in or registered; empty for none. */
export const listModuleCheckedTypes = (module: string): string[] => {
  return typesWhere({
    root: 'project',
    holds: (definition) => {
      return definition.checkedBy?.includes(module) ?? false;
    },
  });
};

/** The types an organization action is checked on, built-in or registered; empty for none. */
export const listGroupActionCheckedTypes = (action: string): string[] => {
  return typesWhere({
    root: 'organization',
    holds: (definition) => {
      return definition.groupActions?.includes(action) ?? false;
    },
  });
};

/** Every built-in organization action. */
export const listBuiltInGroupActions = (): string[] => {
  return [
    ...new Set(
      Object.values(BUILT_IN_SRN_TYPES).flatMap((definition) => {
        return definition.groupActions ?? [];
      })
    ),
  ];
};

/** Every type a built-in organization action is checked on below the organization itself. */
export const listBuiltInGroupTypes = (): string[] => {
  return Object.keys(BUILT_IN_SRN_TYPES).filter((type) => {
    const { groupActions = [] } = BUILT_IN_SRN_TYPES[type];
    return type !== 'organization' && groupActions.length > 0;
  });
};
