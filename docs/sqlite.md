# SQLite

SQLite stores resource-owned databases in local files. Each resource using
`SQLite.*` gets its own database, connection queue and schema history. MySQL,
PostgreSQL and SQLite can run together, or SQLite can be the only backend.
Existing MySQL APIs still require MySQL; SQL is not translated.

## Installation and storage

SQLite uses FXServer's built-in Node.js 22 SQLite module in worker threads.
There are no native npm addons to install. The selected FXServer artifact must
support `node:sqlite`, workers and the permissions below. SQLite is loaded only
when a resource first opens its database; an unavailable SQLite runtime does
not disable MySQL or PostgreSQL.

For stock Linux, use **build 35245 or newer**. Build 35245 is the verified
SQLite baseline in the packaged FXServer gate. The older build 25770 used by
previous connector tests lacks the worker permission command and reliable
cross-runtime caller attribution, so it cannot support resource-owned SQLite.
Calls without runtime-verified ownership remain rejected; the connector never
trusts a caller-supplied resource name as a compatibility fallback.

Copy the packaged `qbxsql/storage/qbxsql_data` directory beside `qbxsql` in your
server's resources directory **once**. It is persistent storage: preserve it
when upgrading either the connector or the consuming resources. Never store
databases inside the `qbxsql` folder itself: updates replace that folder.

```cfg
add_unsafe_worker_permission "qbxsql"
add_filesystem_permission qbxsql write qbxsql_data
set qbxsql_sqlite_connection_string "sqlite:@qbxsql_data/{resource}/main.sqlite"
ensure qbxsql_data
ensure qbxsql
```

For example, `qbx_adminmenu` opens
`@qbxsql_data/qbx_adminmenu/main.sqlite`; `qbx_garages` opens
`@qbxsql_data/qbx_garages/main.sqlite`. Both can use a table named `preferences`.
The connector creates parent directories and databases on demand. The storage
resource must already be installed and discoverable by FXServer.

The connection string is an administrator-controlled storage template. Managed
paths must contain exactly one `{resource}` and end in `.sqlite`. Paths are
portable, relative to a resource mount, and cannot contain traversal, device
names, symlinks or junctions. Each file records its owning resource before
queries are allowed; resource renames, including case-only renames, require
an explicit data migration.

To store each file inside its owning resource instead:

```cfg
set qbxsql_sqlite_connection_string "sqlite:resource:data/main.sqlite"
add_filesystem_permission qbxsql write qbx_adminmenu
```

This resolves to `@qbx_adminmenu/data/main.sqlite` for that caller. Grant access
for every consuming resource. Some FXServer builds also require matching
`author` metadata for cross-resource writes. The provided storage resource has
the same author as qbxsql. Permission grants must be configured before startup.
Replacing a resource directory must preserve its database files.

Database files are server data. Keep them out of source control, releases and
manifest `files`/`shared_scripts` lists. SQLite manages its own journals: do not
delete `-wal`, `-shm` or `-journal` files as cleanup.

## Resource API

```lua
dependency 'qbxsql'
server_scripts {
    '@qbxsql/lib/SQLite.lua',
    'server/database.lua'
}
```

```lua
SQLite.ready.await()
local row = SQLite.single.await(
    'SELECT value FROM preferences WHERE key = ?', { 'theme' }
)
```

Each call targets the runtime's invoking resource. File paths and owner names
are not query arguments. Calls with a mismatched claimed resource or an
unidentifiable caller are rejected. This prevents accidental cross-resource
routing; the connector is not a security sandbox for untrusted server scripts.

| Method | Result |
| --- | --- |
| `SQLite.query` | Array of rows |
| `SQLite.single` | First row or nil |
| `SQLite.scalar` | First column of the first row or nil |
| `SQLite.execute` | `{ rows, changes, lastInsertRowid, fields }` |
| `SQLite.transaction` | Execute result for each statement |
| `SQLite.startTransaction` | True on commit, false on requested rollback |
| `SQLite.ready` | Waits for this resource's database |
| `SQLite.isReady()` | Readiness without opening a database |
| `SQLite.status()` | This resource's database diagnostics, or nil before opening |
| `SQLite.backup` | `{ path = '...' }` for a consistent snapshot |

Query, execute, transaction, schema and backup methods accept callbacks and
have `.await` forms. Callbacks receive `(result, error)`. Await forms reject on
errors. `ready(callback)` runs its callback once this database is ready.

Queries accept one SQL statement and positional `?` parameters. Missing sparse
array entries become SQL NULL. Named parameters, identifier placeholders and
multiple SQL statements are rejected. Use `transaction` for statement groups.
File operations (`ATTACH`, `DETACH`, `VACUUM`), arbitrary PRAGMA changes and raw
transaction control are reserved to the connector. Extension loading is disabled.

Integer results in JavaScript's safe integer range are numbers; larger integers
are decimal strings. BLOB results are numeric byte arrays. Bind binary data
with `SQLite.blob({ 0, 1, 127, 255 })`; the helper accepts a dense array of integer
bytes from 0 through 255, including an empty array, up to 16 MiB. Ordinary nested
tables are not binary values or implicit JSON: encode JSON with `json.encode`
before binding it. Boolean parameters use 0/1; dates should use an explicit
application storage convention.
`changes` counts rows modified by the statement. `lastInsertRowid` is nullable;
use `INSERT ... RETURNING id` when the exact inserted key is required, including
upserts and tables without rowids.

```lua
SQLite.execute.await('INSERT INTO images (name, bytes) VALUES (?, ?)', {
    'sample', SQLite.blob({ 0, 1, 127, 255 })
})
local bytes = SQLite.scalar.await('SELECT bytes FROM images WHERE name = ?', { 'sample' })
assert(bytes[4] == 255)
```

Callback errors contain `code`, `message`, and an optional native `sqliteCode`.
Lua errors crossing a CFX function reference, including `startTransaction` and
its query function, carry the safe message as an error string. Native
SQL error text and bound values are omitted. Worker, storage permission and
capacity failures include a safe operational explanation. For schema drift,
call `SQLite.Schema.plan.await(schema)` to inspect the proposed SQL explicitly.

```lua
SQLite.transaction.await({
    { query = 'UPDATE counters SET value = value - ? WHERE name = ?', parameters = { 1, 'a' } },
    { query = 'UPDATE counters SET value = value + ? WHERE name = ?', parameters = { 1, 'b' } }
})

SQLite.startTransaction.await(function(query)
    local rows = query('SELECT value FROM counters WHERE name = ?', { 'a' })
    if rows[1].value < 1 then return false end
    query('UPDATE counters SET value = value - 1 WHERE name = ?', { 'a' })
    return true
end)
```

Use the supplied `query` function inside callback transactions. The connection
is exclusively leased until commit/rollback; an ordinary `SQLite.*` call for
the same resource waits behind that lease. Transactions never span resources
or database backends. Writes whose outcome is uncertain are not replayed.
If SQLite automatically rolls back a transaction (for example, an
`INSERT OR ROLLBACK` constraint failure), further queries and commit attempts
on that transaction fail with `QBXSQL_SQLITE_TRANSACTION_ABORTED` (or its safe
message across Lua function references), even if the
callback catches the original error. Returning `false` still completes rollback
cleanup. Start a new transaction before doing more work.

## Schema provisioning

Importing `SQLite.lua` includes `SQLite.Schema`. The owning resource declares
its schema and awaits provisioning before starting dependent handlers:

```lua
SQLite.Schema.ensure.await({
    version = 1,
    tables = {
        preferences = {
            columns = {
                key = { type = 'text', primary = true },
                value = { type = 'text' }
            }
        }
    }
})
```

See the [admin preferences example](../examples/sqlite-admin-preferences.lua).
Each file contains its own ownership, schema version and migration checksums.
Schema changes and their journal updates use the same transaction/connection.
Repeated provisioning is idempotent. Existing unmanaged tables require explicit
adoption; incompatible changes require versioned migrations.
Adoption verifies the actual nullability of existing primary keys. In non-STRICT
rowid tables, a text or composite primary key alone does not enforce `NOT NULL`;
such columns require an explicit migration before adopting a nonnullable schema.

Provision schemas before creating temporary tables, views or indexes on the
resource's connection. Provisioning refuses temporary objects because SQLite
can resolve them ahead of persistent tables. Drop temporary objects before
planning or ensuring a schema; migrations cannot leave temporary objects behind.

`SQLite.Schema.plan`, `ensure`, `planAdoption` and `adopt` follow the connector's
plan/ensure/adoption workflow. Adoption methods take `(schema, baselineVersion)`.
The global `qbxsql_schema_mode` supports `auto`, `plan` and `off` for SQLite too.
SQLite types and migrations are native to SQLite; MySQL/PostgreSQL schema
declarations must be adapted. Destructive changes are never inferred silently.

## Operations

| Convar | Default | Meaning |
| --- | --- | --- |
| `qbxsql_sqlite_workers` | 2 | Worker limit, from 1 to 16 |
| `qbxsql_sqlite_max_databases` | 128 | Maximum simultaneously open resource databases |
| `qbxsql_sqlite_busy_timeout` | 5000 | Maximum SQLite lock wait in milliseconds |
| `qbxsql_sqlite_durable` | true | FULL synchronous commits; false opts into NORMAL |

The `qbxsql_sqlite_` prefix also accepts the common queue, wait, transaction,
health and slow-query options described in [operations](operations.md).
SQLite always uses one exclusively leased connection per file. Workers are
shared across files with stable assignment; a long synchronous statement can
delay other files assigned to the same worker. Database file locks remain separate.
A call waits at most 30 seconds for a statement or backup. After that it fails
with `QBXSQL_SQLITE_WORKER_TIMEOUT`, as do calls running on the same worker for
other files. The statement itself keeps running and can still save its changes;
until it ends, every file on that worker waits. Check the data before repeating
a write.

`qbxsql_status` includes a SQLite map keyed by resource name. Databases open
lazily, so the map is empty until a resource uses SQLite. Reaching the open
database limit returns an actionable error; stop unused resources or increase
the configured limit. Resource stop closes its database and rejects pending
work; restarting reopens the existing file. Save data while the resource is
running: writes sent from its own `onResourceStop` handler are lost. Connector
shutdown closes all databases and workers. These operations never delete
persistent files.

WAL and foreign keys are enabled. Busy/locked errors are contention, not a
network outage. Keep transactions short and use local disks. In-memory storage
and network filesystem databases are not supported by these storage templates.

`SQLite.backup.await()` creates a uniquely named sibling `.sqlite` snapshot
without overwriting previous backups. Use snapshots for live backups; copying
only an open main database file can omit committed changes still in its WAL.
Snapshots are never removed automatically. Copy them to another disk and delete
the ones you no longer need.

To restore a snapshot:

1. Stop the server, or at least the resource that owns the database.
2. Move `main.sqlite` to another folder, together with `main.sqlite-wal` and
   `main.sqlite-shm` if they exist. A crash leaves these files behind, and an old
   `-wal` file next to the restored database corrupts it.
3. Copy the snapshot to the original place and name it `main.sqlite`.
4. Start the server or the resource again.

Keep the database filename and resource identity stable across renames or
migrate the data explicitly.

## SQLite schema reference

`SQLite.Schema.ensure.await(schema)` resolves the calling resource's database.
Every schema has a positive integer `version`, a `tables` map and an optional
`migrations` array. Identifiers use ASCII letters, digits and underscores, start
with a letter or underscore, and contain at most 100 characters. The `sqlite_`,
`qbxsql_` and `_qbxsql_` prefixes are reserved. Table names and index names must be
unique without regard to case within the file.

| Definition | Supported fields |
| --- | --- |
| Column | `type`: `integer`, `real`, `text`, `blob`, `any`; `nullable`, `primary`, `autoIncrement`, `default`, `defaultExpression` |
| Table | `columns`, `primaryKey`, `indexes`, `foreignKeys`, `strict`, `withoutRowid` |
| Index | `name`, `columns`, `unique` |
| Foreign key | `name`, `columns`, `references = { table, columns }`, `onDelete`, `onUpdate` |

Columns default to `NOT NULL`. Set `nullable = true` explicitly for optional
values. Literal defaults accept text, finite numbers and booleans (stored as
`1`/`0`). Integer-valued numeric defaults must be safely representable; use a
decimal string for exact integers outside JavaScript's safe range. A null
default requires a nullable column. `defaultExpression` accepts
`CURRENT_TIMESTAMP`, `CURRENT_DATE` and `CURRENT_TIME`. Do not combine literal
and expression defaults. JSON belongs in a `text` column and must be encoded
and decoded by the caller; `blob` stores binary values.

Tables default to `STRICT`. Use `strict = false` explicitly when SQLite's normal
dynamic typing is required. `any` preserves arbitrary SQLite values in STRICT
tables. Use either column `primary = true` declarations or table
`primaryKey = { 'column_a', 'column_b' }`. `autoIncrement = true` requires one
`integer` column with `primary = true`; most integer primary keys do not need
it because SQLite already allocates a rowid. `withoutRowid = true` requires a
primary key and cannot be combined with `autoIncrement`.

Lua tables have no order, so the columns of a created table can be in any order.
Always name the columns in an `INSERT`, and use `primaryKey` when the order of
the key columns matters.

Foreign key actions accept `RESTRICT`, `CASCADE`, `SET NULL`, `SET DEFAULT` and
`NO ACTION`. `SET NULL` requires nullable child columns. Foreign keys remain
enabled during migrations. CHECK constraints, generated columns, expression or
partial indexes, custom collations and deferred foreign keys are not part of
this declarative format; provisioning reports incompatible existing definitions
instead of silently accepting them.

New tables and their indexes, nonunique indexes on existing tables, and nullable
or literal-default columns can be added automatically. Changes to existing
columns, primary keys, foreign keys, table options, unique indexes on existing
data, and removals require explicit migrations. SQLite DDL reserves the file's
writer even for safe additions. Same-version safe additions are accepted with
a warning; increment versions when publishing schema changes.

Each migration has `version`, `name`, `operations` and `allowBlocking = true`.
Pending migrations also require `set qbxsql_schema_allow_blocking true` from the
operator. Operations are:

- `renameTable`: `from`, `to`.
- `renameColumn`: `table`, `from`, `to`.
- `addColumn`: `table`, `column`, `definition`.
- `addIndex`: `table`, `definition`.
- `dropIndex`: `table`, `index`.
- `dropColumn`: `table`, `column`, `allowDataLoss = true`.
- `dropTable`: `table`, `allowDataLoss = true`.
- `releaseTable`: `table`, `allowOwnershipTransfer = true`; retains the table
  but removes it from the managed declaration.
- `sql`: `sql`, `allowDataLoss = true`; one transactional table/index DDL or
  INSERT/UPDATE/DELETE statement per operation. Metadata references and manual
  transaction control are prohibited.

For example, a version 2 schema can rename a column while preserving its data:

```lua
local schema = {
    version = 2,
    tables = {
        preferences = {
            columns = {
                license = { type = 'text', primary = true },
                style = { type = 'text', default = 'dark' }
            }
        }
    },
    migrations = {
        {
            version = 2,
            name = 'Rename theme to style',
            allowBlocking = true,
            operations = {
                { type = 'renameColumn', table = 'preferences', from = 'theme', to = 'style' }
            }
        }
    }
}
SQLite.Schema.ensure.await(schema)
```

For a type conversion or table-constraint change, write explicit migration
operations to create a replacement table, copy and convert data, drop the old
table, and rename the replacement. Recreate its declared indexes and handle
referencing tables in a foreign-key-safe order. All operations, verification and
the migration journal commit together; any failure rolls back the entire run.
Foreign key violations block the commit. SQLite does not perform an implicit
table rebuild or guess how existing values should be converted.

A fresh database is created directly from the target declaration. Historical
migrations are recorded as baselines and are not replayed. Existing databases
apply only migrations above their recorded version. Recorded migration
definitions, including their names and flags, must remain unchanged and must
stay in the declaration; changed, removed or newly introduced historical
migrations are rejected. Schema version downgrades are rejected too.

Use `SQLite.Schema.planAdoption.await(schema, baselineVersion)` to inspect an
existing unmanaged database and `SQLite.Schema.adopt.await(schema,
baselineVersion)` to claim it. The baseline is an integer from `0` through the
target version; migrations above it run before the final declaration is
verified. Using the target version adopts an already matching schema without
running historical migrations. Adoption cannot replace an existing registration
or change a database's recorded resource owner. Plan calls inspect the file
without creating schema metadata or applying changes; `ensure` in `plan` or
`off` mode reports failure so callers do not mistake a dry run for readiness.
