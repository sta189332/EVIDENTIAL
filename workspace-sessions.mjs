export const workspaceId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

function hasContent(value) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (value && typeof value === 'object') return Object.values(value).some(hasContent);
  return false;
}

function substantive(feature, input, result = null) {
  if (hasContent(result)) return true;
  if (feature === 'references') return hasContent(input?.text);
  return hasContent(input?.prompt) || (Array.isArray(input?.sources) &&
    input.sources.some(source => hasContent([source?.value, source?.text, source?.uploadName])));
}

export function createWorkspaceSessions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_sessions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), feature TEXT NOT NULL,
      state TEXT NOT NULL, title TEXT NOT NULL, item_count INTEGER NOT NULL,
      input TEXT, result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workspace_sessions_history ON workspace_sessions(owner, feature, updated_at);
    UPDATE workspace_sessions SET state='failed', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE state='processing';
  `);
  const summary = 'id, state, title, item_count AS itemCount, created_at AS createdAt, updated_at AS updatedAt';
  const list = db.prepare(`SELECT ${summary}, input, result FROM workspace_sessions WHERE owner=? AND feature=? ORDER BY updated_at DESC,rowid DESC`);
  const find = db.prepare(`SELECT ${summary}, input, result FROM workspace_sessions WHERE owner=? AND feature=? AND id=?`);
  const save = db.prepare(`INSERT INTO workspace_sessions
    (id,owner,feature,state,title,item_count,input,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET state=excluded.state,title=excluded.title,item_count=excluded.item_count,
      input=excluded.input,updated_at=excluded.updated_at
    WHERE owner=excluded.owner AND feature=excluded.feature AND state IN ('incomplete','failed')`);
  const settle = db.prepare(`UPDATE workspace_sessions SET state=?,result=?,updated_at=?
    WHERE owner=? AND feature=? AND id=? AND state='processing'`);
  const now = () => new Date().toISOString();

  return {
    list: (owner, feature) => list.all(owner, feature).flatMap(({ input, result, ...row }) =>
      substantive(feature, JSON.parse(input), JSON.parse(result)) ? [row] : []),
    get(owner, feature, id) {
      const row = find.get(owner, feature, id);
      return row && { ...row, input: JSON.parse(row.input), result: JSON.parse(row.result) };
    },
    start(owner, feature, id, { title, count, input }, state = 'processing') {
      if (!workspaceId(id) || !substantive(feature, input)) return false;
      const date = now();
      return save.run(id, owner, feature, state, title, count, JSON.stringify(input), date, date).changes > 0;
    },
    finish(owner, feature, id, result) {
      settle.run(result ? 'completed' : 'failed', JSON.stringify(result), now(), owner, feature, id);
    }
  };
}
