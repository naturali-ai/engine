import { END_OF_FUNCTION } from './triggerFunction';

/**
 * A formation's version moves on every write a reader can see, whoever writes
 * and whatever they say it is: its own row's, and its resources'.
 */
export const FORMATION_VERSION = `
  CREATE OR REPLACE FUNCTION formations_version() RETURNS trigger AS $$
  BEGIN
    NEW.version := OLD.version + 1;
    RETURN NEW;
  END ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER formations_version BEFORE UPDATE ON formations
    FOR EACH ROW EXECUTE FUNCTION formations_version();`;

export const FORMATION_RESOURCE_VERSION = `
  CREATE OR REPLACE FUNCTION formation_resources_version() RETURNS trigger AS $$
  BEGIN
    UPDATE formations SET version = version + 1 WHERE id = NEW.formation_id;
    RETURN NULL;
  END ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER formation_resources_version
    AFTER INSERT OR UPDATE ON formation_resources
    FOR EACH ROW EXECUTE FUNCTION formation_resources_version();`;
