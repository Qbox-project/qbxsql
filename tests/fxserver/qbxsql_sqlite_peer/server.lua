local ready = false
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

exports('sqliteFixtureReady', function() return ready end)
exports('sqliteFixtureValue', function()
    return SQLite.scalar.await('SELECT value FROM preferences WHERE key = ?', { 'owner' })
end)

CreateThread(function()
    local success, failure = pcall(function()
        SQLite.ready.await()
        SQLite.Schema.ensure.await(schema)
        SQLite.execute.await(
            'INSERT INTO preferences (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
            { 'owner', GetCurrentResourceName() }
        )
        assert(SQLite.scalar.await('SELECT value FROM preferences WHERE key = ?', { 'owner' }) == GetCurrentResourceName(),
            'Peer did not read its own database')
        ready = true
        print('QBXSQL_SQLITE_PEER_PASS')
    end)
    if not success then
        print(('QBXSQL_SQLITE_TEST_FAIL:peer:%s'):format(type(failure) == 'table' and json.encode(failure) or tostring(failure)))
    end
end)
