import { describe, expect, it } from 'vite-plus/test';
import { canonicalTriggerSql } from '../../src/drizzle/sqlite-triggers.ts';

const generated = `CREATE TRIGGER \`posts_audit\` -- void:managed
AFTER INSERT ON \`posts\`
FOR EACH ROW
BEGIN
  INSERT INTO \`audit\` (post_id, action) VALUES (NEW.\`id\`, 'a  b');
END;`;

describe('canonicalTriggerSql', () => {
  it('ignores quoting, case, comments, IF NOT EXISTS and an implied FOR EACH ROW', () => {
    const handWritten = `create trigger if not exists "posts_audit" after insert on posts
begin insert into audit (post_id, action) values (new.id, 'a  b'); end`;

    expect(canonicalTriggerSql(handWritten)).toBe(canonicalTriggerSql(generated));
  });

  it('keeps whitespace inside string literals', () => {
    expect(canonicalTriggerSql(generated.replace("'a  b'", "'a b'"))).not.toBe(
      canonicalTriggerSql(generated),
    );
  });
});
