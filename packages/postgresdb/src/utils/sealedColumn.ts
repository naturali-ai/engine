import { DataType, type Model } from '@ttoss/postgresdb';

/**
 * How a sealed column's value is encrypted and read back. The key belongs to
 * the server, so it installs one at boot (`installColumnCipher`); a column
 * read or written with none installed fails rather than store the clear value.
 */
export type ColumnCipher = {
  seal: (value: unknown) => string;
  open: (sealed: string) => unknown;
};

let installed: ColumnCipher | undefined;

export const installColumnCipher = (args: { cipher: ColumnCipher }): void => {
  installed = args.cipher;
};

const cipher = (): ColumnCipher => {
  if (!installed) {
    throw new Error('No column cipher is installed to read a sealed column.');
  }
  return installed;
};

/**
 * Every model attribute that holds a caller's credential (a `tool_context`, or
 * an authority carrying one) is declared through this, so the row stores it
 * only encrypted and the attribute reads as the value it was given.
 * `tests/harness/sealedColumns.test.mjs` refuses one declared otherwise.
 */
export const sealedColumn = (args: { attribute: string; field: string }) => {
  return {
    type: DataType.TEXT,
    allowNull: true,
    field: args.field,
    get(this: Model): unknown {
      const stored: unknown = this.getDataValue(args.attribute);
      return typeof stored === 'string' ? cipher().open(stored) : null;
    },
    set(this: Model & Record<string, unknown>, value: unknown): void {
      this.setDataValue(
        args.attribute,
        value === null || value === undefined ? null : cipher().seal(value)
      );
      // Written even when null stays null, so the expand's trigger clears a
      // clear value the previous release left beside it.
      this.changed(args.attribute, true);
    },
  };
};
