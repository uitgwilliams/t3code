const { createHash } = require("node:crypto");
const { serialize } = require("node:v8");
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;

function hashRows(database, query) {
  const statement = database.prepare(query);
  statement.setReadBigInts(true);
  const hash = createHash("sha256");
  for (const row of statement.iterate()) {
    const bytes = serialize(row);
    hash.update(`${bytes.length}:`).update(bytes);
  }
  return hash.digest("hex");
}

function dataFingerprint(database) {
  const schema = hashRows(
    database,
    "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name",
  );
  const tables = database
    .prepare(`
    SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table'
      AND name <> 'sqlite_schema' ORDER BY name
  `)
    .all();
  const data = tables.map(({ name, wr }) => {
    const table = quote(name);
    const keys = database
      .prepare(`SELECT name FROM pragma_table_xinfo(?) WHERE pk > 0 ORDER BY pk`)
      .all(name)
      .map(({ name }) => quote(name));
    const where =
      name === "orchestration_v2_projection_metadata"
        ? " WHERE projection_name <> 'legacy-receipts-through'"
        : "";
    // Rowid tables are copied in rowid order, including when SQLite renumbers implicit rowids.
    const order = wr === 0 ? "_rowid_" : keys.join(", ");
    return [name, hashRows(database, `SELECT * FROM ${table}${where} ORDER BY ${order}`)];
  });
  return JSON.stringify({ schema, data });
}

function verify(database) {
  const integrity = database.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
    throw new Error("SQLite integrity check failed on the staged database");
  }
  if (database.prepare("PRAGMA foreign_key_check").get() !== undefined) {
    throw new Error("SQLite foreign-key check failed on the staged database");
  }
}

switch (workerData.operation) {
  case "snapshot": {
    const database = new DatabaseSync(workerData.sourcePath, { readOnly: true });
    try {
      if (workerData.incremental)
        database.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA temp_store = FILE");
      database.prepare("VACUUM INTO ?").run(workerData.snapshotPath);
    } finally {
      database.close();
    }
    break;
  }
  case "verify": {
    const database = new DatabaseSync(workerData.snapshotPath);
    try {
      database.exec("PRAGMA temp_store = FILE");
      if (database.prepare("PRAGMA auto_vacuum").get().auto_vacuum !== 2) {
        throw new Error("The staged database does not use incremental auto_vacuum");
      }
      verify(database);
      for (const name of [
        "orchestration_v2_message_search",
        "orchestration_v2_message_cjk_search",
      ]) {
        if (
          database
            .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
            .get(name)
        ) {
          database.exec(`INSERT INTO ${name} (${name}) VALUES ('integrity-check')`);
        }
      }
      const original = new DatabaseSync(workerData.sourcePath, { readOnly: true });
      try {
        if (dataFingerprint(database) !== dataFingerprint(original)) {
          throw new Error(
            "The staged schema or table contents differ from the original generation",
          );
        }
      } finally {
        original.close();
      }
    } finally {
      database.close();
    }
    break;
  }
  case "recover": {
    const database = new DatabaseSync(workerData.snapshotPath);
    try {
      database.exec("PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL");
      if (database.prepare("PRAGMA journal_mode = DELETE").get().journal_mode !== "delete") {
        throw new Error("Could not checkpoint the retained generation");
      }
      verify(database);
    } finally {
      database.close();
    }
    break;
  }
  default:
    throw new Error("Unknown database snapshot operation");
}
