local owner = GetCurrentResourceName()
local schema = {
    version = 1,
    tables = {
        preferences = {
            columns = {
                key = { type = 'text', primary = true },
                value = { type = 'text' }
            }
        }
    }
}
local migratedSchema = {
    version = 2,
    tables = {
        preferences = {
            columns = {
                key = { type = 'text', primary = true },
                setting = { type = 'text' }
            }
        }
    },
    migrations = {
        {
            version = 2,
            name = 'rename_value_to_setting',
            allowBlocking = true,
            operations = {
                { type = 'renameColumn', table = 'preferences', from = 'value', to = 'setting' }
            }
        }
    }
}

local function assertEqual(actual, expected, label)
    assert(actual == expected, ('%s: expected %s, received %s'):format(label, tostring(expected), tostring(actual)))
end

local function assertTransactionAborted(failure)
    -- CFX function references turn rejected JS promises into Lua error strings.
    if type(failure) == 'table' then
        assertEqual(failure.code, 'QBXSQL_SQLITE_TRANSACTION_ABORTED', 'automatic rollback error code')
    else
        assert(tostring(failure):find('SQLite rolled back the transaction.', 1, true), 'automatic rollback error message')
    end
end

local function callbackAwait(invoke)
    local response = promise.new()
    invoke(function(result, err)
        response:resolve({ result = result, error = err })
    end)
    return Citizen.Await(response)
end

local function verifyPeer()
    local deadline = GetGameTimer() + 30000
    while not exports.qbxsql_sqlite_peer:sqliteFixtureReady() and GetGameTimer() < deadline do Wait(10) end
    assert(exports.qbxsql_sqlite_peer:sqliteFixtureReady(), 'SQLite peer did not become ready')
    assertEqual(exports.qbxsql_sqlite_peer:sqliteFixtureValue(), 'qbxsql_sqlite_peer', 'peer database ownership')
end

local function runTests()
    assertEqual(SQLite.ready.await(function() return false end), false, 'ready callback return value')
    assertEqual(SQLite.isReady(), true, 'SQLite ready state')
    assertEqual(SQLite.status().dialect, 'sqlite', 'SQLite health dialect')
    assertEqual(SQLite.status().resource, owner, 'SQLite health resource')

    local existing = SQLite.scalar.await("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'preferences'")
    if existing then
        local repeated = SQLite.Schema.ensure.await(migratedSchema)
        assertEqual(#repeated.appliedMigrations, 0, 'restart migration idempotence')
        assertEqual(SQLite.scalar.await('SELECT setting FROM preferences WHERE key = ?', { 'restart' }),
            owner .. ':persisted', 'resource restart persistence')
        assertEqual(SQLite.scalar.await("SELECT COUNT(*) FROM preferences WHERE key LIKE 'auto_rollback_%'"),
            0, 'automatic rollback remains intact after restart')
        verifyPeer()
        print('QBXSQL_SQLITE_TEST_PASS')
        return
    end

    SQLite.execute.await('CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    local adoptionSchema = {
        version = 1,
        tables = { preferences = { strict = false, columns = schema.tables.preferences.columns } }
    }
    local adoptionPlan = SQLite.Schema.planAdoption.await(adoptionSchema, 1)
    assertEqual(adoptionPlan.actions[1].kind, 'alterColumn', 'nullable primary key requires a migration')
    assertEqual(adoptionPlan.actions[1].automatic, false, 'nullable primary key cannot be adopted automatically')
    assertEqual(pcall(SQLite.Schema.adopt.await, adoptionSchema, 1), false, 'nullable primary key adoption refusal')
    SQLite.execute.await('DROP TABLE preferences')

    local plan = SQLite.Schema.plan.await(schema)
    assert(#plan.actions > 0, 'Initial SQLite schema plan is empty')
    local ensured = SQLite.Schema.ensure.await(schema)
    assertEqual(ensured.version, 1, 'initial schema version')
    local inserted = SQLite.execute.await('INSERT INTO preferences (key, value) VALUES (?, ?) RETURNING key', { 'owner', owner })
    assertEqual(inserted.changes, 1, 'insert changes')
    assert(inserted.lastInsertRowid ~= nil, 'insert rowid is missing')
    assertEqual(inserted.rows[1].key, 'owner', 'INSERT RETURNING')
    assertEqual(inserted.fields[1].name, 'key', 'result metadata')
    local read = callbackAwait(function(done)
        SQLite.single('SELECT value FROM preferences WHERE key = ?', { 'owner' }, done)
    end)
    assert(read.error == nil, 'SQLite callback query failed')
    assertEqual(read.result.value, owner, 'callback result')

    local converted = SQLite.single.await("SELECT 9007199254740993 AS large, X'00017FFF' AS payload, NULL AS missing_value")
    assertEqual(converted.large, '9007199254740993', 'large integer serialization')
    assertEqual(type(converted.payload), 'table', 'BLOB result type')
    assertEqual(#converted.payload, 4, 'BLOB length')
    assertEqual(converted.payload[1], 0, 'BLOB first byte')
    assertEqual(converted.payload[4], 255, 'BLOB final byte')
    assertEqual(converted.missing_value, nil, 'NULL serialization')
    local binary = SQLite.scalar.await('SELECT ?', { SQLite.blob({ 0, 1, 127, 255 }) })
    assertEqual(#binary, 4, 'bound BLOB length')
    assertEqual(binary[1], 0, 'bound BLOB first byte')
    assertEqual(binary[4], 255, 'bound BLOB final byte')
    local emptyInfo = SQLite.single.await("SELECT typeof(?) AS kind, length(?) AS size, ? AS payload, X'' AS literal", {
        SQLite.blob({}), SQLite.blob({}), SQLite.blob({})
    })
    assertEqual(emptyInfo.kind, 'blob', 'empty bound BLOB storage type')
    assertEqual(emptyInfo.size, 0, 'empty bound BLOB SQL length')
    assertEqual(#emptyInfo.payload, 0, 'empty bound BLOB result')
    assertEqual(#emptyInfo.literal, 0, 'empty SQL BLOB result')
    assertEqual(#SQLite.scalar.await('SELECT ?', { SQLite.blob({}) }), 0, 'empty bound BLOB')
    assertEqual(pcall(SQLite.blob, { 256 }), false, 'out-of-range BLOB byte refusal')
    assertEqual(pcall(SQLite.blob, { [1] = 0, [3] = 255 }), false, 'sparse BLOB refusal')

    local transaction = SQLite.transaction.await({
        { query = 'INSERT INTO preferences (key, value) VALUES (?, ?)', parameters = { 'statement', 'committed' } },
        { query = 'SELECT value FROM preferences WHERE key = ?', parameters = { 'statement' } }
    })
    assertEqual(transaction[1].changes, 1, 'statement transaction insert')
    assertEqual(transaction[2].rows[1].value, 'committed', 'statement transaction query')
    local failed = callbackAwait(function(done)
        SQLite.transaction({
            { query = 'INSERT INTO preferences (key, value) VALUES (?, ?)', parameters = { 'rollback', 'discarded' } },
            { query = 'INSERT INTO preferences (key, value) VALUES (?, ?)', parameters = { 'owner', 'duplicate' } }
        }, done)
    end)
    assert(type(failed.error) == 'table' and failed.error.code, 'transaction failure omitted structured error')
    assertEqual(SQLite.scalar.await('SELECT COUNT(*) FROM preferences WHERE key = ?', { 'rollback' }), 0, 'statement transaction rollback')
    assertEqual(SQLite.startTransaction.await(function(query)
        query('INSERT INTO preferences (key, value) VALUES (?, ?)', { 'callback_rollback', 'discarded' })
        return false
    end), false, 'callback transaction rollback result')
    assertEqual(SQLite.scalar.await('SELECT COUNT(*) FROM preferences WHERE key = ?', { 'callback_rollback' }), 0, 'callback transaction rollback')
    assertEqual(SQLite.startTransaction.await(function(query)
        query('INSERT INTO preferences (key, value) VALUES (?, ?)', { 'callback_commit', 'committed' })
        return true
    end), true, 'callback transaction commit result')
    assertEqual(SQLite.scalar.await('SELECT value FROM preferences WHERE key = ?', { 'callback_commit' }), 'committed', 'callback transaction commit')

    for _, commit in ipairs({ false, true }) do
        local completed, result = pcall(SQLite.startTransaction.await, function(query)
            query('INSERT INTO preferences (key, value) VALUES (?, ?)', { 'auto_rollback_before', 'discarded' })
            assertEqual(pcall(query, 'INSERT OR ROLLBACK INTO preferences (key, value) VALUES (?, ?)',
                { 'owner', 'duplicate' }), false, 'automatic rollback constraint error')
            local continued, failure = pcall(query, 'INSERT INTO preferences (key, value) VALUES (?, ?)',
                { 'auto_rollback_after', 'must not commit' })
            assertEqual(continued, false, 'queries cannot continue after automatic rollback')
            assertTransactionAborted(failure)
            return commit
        end)
        if commit then
            assertEqual(completed, false, 'automatically rolled-back transaction cannot commit')
            assertTransactionAborted(result)
        else
            assertEqual(completed, true, 'automatic rollback cleanup succeeds')
            assertEqual(result, false, 'automatic rollback result')
        end
        assertEqual(SQLite.scalar.await("SELECT COUNT(*) FROM preferences WHERE key LIKE 'auto_rollback_%'"),
            0, 'automatic rollback prevents later autocommitted writes')
    end

    local spoof = callbackAwait(function(done)
        exports.qbxsql:sqliteQuery('SELECT 1', {}, done, 'qbxsql_sqlite_peer')
    end)
    assertEqual(spoof.error.code, 'QBXSQL_SQLITE_RESOURCE_MISMATCH', 'forged owner refusal')
    local attach = callbackAwait(function(done)
        SQLite.query("ATTACH DATABASE ':memory:' AS another", {}, done)
    end)
    assert(type(attach.error) == 'table' and attach.error.code, 'ATTACH was not refused')
    local secretFailure = callbackAwait(function(done)
        SQLite.query('SELECT "secret-token-should-never-leak" FROM missing_private_table', {}, done)
    end)
    assert(type(secretFailure.error) == 'table', 'query error was not structured')
    assert(not json.encode(secretFailure.error):find('secret%-token'), 'query text leaked through error payload')

    verifyPeer()
    assertEqual(SQLite.scalar.await('SELECT value FROM preferences WHERE key = ?', { 'owner' }), owner, 'isolated table contents')
    local migrated = SQLite.Schema.ensure.await(migratedSchema)
    assertEqual(migrated.appliedMigrations[1], 2, 'explicit SQLite migration')
    assertEqual(SQLite.scalar.await('SELECT setting FROM preferences WHERE key = ?', { 'owner' }), owner, 'migration preserves data')
    verifyPeer()
    SQLite.execute.await('INSERT INTO preferences (key, setting) VALUES (?, ?)', { 'restart', owner .. ':persisted' })
    local backup = SQLite.backup.await()
    assert(type(backup.path) == 'string' and backup.path:find(owner, 1, true), 'backup path does not belong to caller')
    print('QBXSQL_SQLITE_BACKUP:' .. backup.path)
    print('QBXSQL_SQLITE_TEST_INITIAL_PASS')
end

CreateThread(function()
    local success, failure = pcall(runTests)
    if not success then
        print(('QBXSQL_SQLITE_TEST_FAIL:%s'):format(type(failure) == 'table' and json.encode(failure) or tostring(failure)))
    end
end)
