import { installColumnCipher } from '@naturali/engine-postgresdb';

import { openValue, sealValue } from './queuedSecrets';

/**
 * A row's credential (`sealedColumn` in `@naturali/engine-postgresdb`) rests
 * under the key queued items are sealed with. A value that does not open fails
 * without quoting it: it may be the credential itself.
 */
export const installSealedColumns = (): void => {
  installColumnCipher({
    cipher: {
      seal: sealValue,
      open: (sealed) => {
        try {
          return openValue(sealed);
        } catch {
          throw new Error(
            'A stored credential cannot be decrypted under SECRETS_ENCRYPTION_KEY.'
          );
        }
      },
    },
  });
};
