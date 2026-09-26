# qbxsql_data

Copy this directory into your server's resources directory once. This is
persistent storage, not a resource to replace during connector updates.

In server.cfg, before starting resources:

```cfg
add_unsafe_worker_permission "qbxsql"
add_filesystem_permission qbxsql write qbxsql_data
set qbxsql_sqlite_connection_string "sqlite:@qbxsql_data/{resource}/main.sqlite"
ensure qbxsql_data
ensure qbxsql
```

Keep the author metadata aligned with qbxsql: some FXServer builds require it
for cross-resource writes. Each consuming resource gets a separate directory
and database. Database and journal files must remain server-side. Never add
them to `files` or `shared_scripts` in a manifest.

Use `SQLite.backup.await()` from the owning resource to create a consistent
snapshot. Preserve this entire directory across updates. Resource shutdown
closes connections but never deletes stored data.
