import { projectPlacementError } from 'src/lib/srnNames';
import {
  START_ACTIONS,
  type StartableType,
  startTarget,
} from 'src/lib/startActions';

// A pure table no request enumerates: every start names a resource, so none
// falls back to "every parent", which no item's name can hold.

describe('startTarget', () => {
  const types = Object.keys(START_ACTIONS) as StartableType[];

  test.each(
    types.flatMap((type) => {
      return [
        [type, false],
        [type, true],
      ] as const;
    })
  )(
    'a start of %s (firing: %s) has a name the registry places',
    (type, firing) => {
      const target = startTarget({ type, id: 'started', firing });

      expect(target.parent?.id ?? target.id).toBe('started');
      expect(
        projectPlacementError({ projectId: 'proj', ...target })
      ).toBeNull();
    }
  );
});
