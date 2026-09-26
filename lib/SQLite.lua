local Await = Citizen.Await
local resourceName = GetCurrentResourceName()
local adapter = exports.qbxsql
local SQLite = SQLite or {}

local function isCallback(value)
    return type(value) == 'function'
        or (type(value) == 'table' and value.__cfx_functionReference ~= nil)
end

local function assertCallback(callback)
    if callback ~= nil and not isCallback(callback) then
        error(('SQLite callback must be a function, received %s'):format(type(callback)))
    end
end

--- Bind explicit binary bytes without treating a Lua table as JSON or SQL syntax.
function SQLite.blob(bytes)
    assert(type(bytes) == 'table', 'SQLite.blob expects an array of bytes')
    local length = #bytes
    assert(length <= 16 * 1024 * 1024, 'SQLite.blob exceeds the 16 MiB limit')
    for key, value in pairs(bytes) do
        assert(type(key) == 'number' and key >= 1 and key <= length and key % 1 == 0,
            'SQLite.blob expects a dense array of bytes')
        assert(type(value) == 'number' and value >= 0 and value <= 255 and value % 1 == 0,
            'SQLite.blob values must be integers from 0 through 255')
    end
    for index = 1, length do
        assert(bytes[index] ~= nil, 'SQLite.blob expects a dense array of bytes')
    end
    return { __qbxsql_sqlite_blob = bytes }
end

local function awaitCall(start)
    local settled = promise.new()
    start(function(result, err)
        if err then settled:reject(err) else settled:resolve(result) end
    end)
    return Await(settled)
end

local function queryCall(method, query, parameters, callback)
    assert(type(query) == 'string', 'SQLite query must be a string')
    if isCallback(parameters) then
        callback = parameters
        parameters = nil
    elseif parameters ~= nil and type(parameters) ~= 'table' then
        error('SQLite parameters must be a table')
    end
    assertCallback(callback)
    return adapter[method](nil, query, parameters, callback, resourceName)
end

for name, exportName in pairs({
    query = 'sqliteQuery', single = 'sqliteSingle', scalar = 'sqliteScalar', execute = 'sqliteExecute'
}) do
    local method = exportName
    SQLite[name] = setmetatable({
        await = function(query, parameters)
            return awaitCall(function(done) return queryCall(method, query, parameters, done) end)
        end
    }, {
        __call = function(_, query, parameters, callback)
            return queryCall(method, query, parameters, callback)
        end
    })
end

local function transactionCall(statements, callback)
    assert(type(statements) == 'table', 'SQLite transaction statements must be a table')
    assertCallback(callback)
    return adapter.sqliteTransaction(nil, statements, callback, resourceName)
end

SQLite.transaction = setmetatable({
    await = function(statements)
        return awaitCall(function(done) return transactionCall(statements, done) end)
    end
}, {
    __call = function(_, statements, callback) return transactionCall(statements, callback) end
})

local function startTransaction(work)
    assert(isCallback(work), 'SQLite transaction callback must be a function')
    return adapter.sqliteStartTransaction(nil, work, resourceName)
end

SQLite.startTransaction = setmetatable({ await = startTransaction }, {
    __call = function(_, work) return startTransaction(work) end
})

function SQLite.isReady()
    return adapter.sqliteIsReady(nil, resourceName)
end

function SQLite.status()
    return adapter.sqliteStatus(nil, resourceName)
end

function SQLite.awaitConnection()
    return adapter.sqliteAwaitConnection(nil, resourceName)
end

local function onReady(callback)
    assertCallback(callback)
    SQLite.awaitConnection()
    if callback then return callback() end
    return true
end

SQLite.ready = setmetatable({ await = onReady }, {
    __call = function(_, callback)
        assertCallback(callback)
        Citizen.CreateThreadNow(function() onReady(callback) end)
    end
})

local function backupCall(callback)
    assertCallback(callback)
    return adapter.sqliteBackup(nil, callback, resourceName)
end

SQLite.backup = setmetatable({
    await = function() return awaitCall(backupCall) end
}, {
    __call = function(_, callback) return backupCall(callback) end
})

SQLite.Schema = SQLite.Schema or {}

local function schemaCall(method, schema, callback)
    assert(type(schema) == 'table', 'SQLite schema must be a table')
    assertCallback(callback)
    return adapter[method](nil, schema, callback, resourceName)
end

for name, exportName in pairs({ ensure = 'sqliteEnsureSchema', plan = 'sqlitePlanSchema' }) do
    local method = exportName
    SQLite.Schema[name] = setmetatable({
        await = function(schema)
            return awaitCall(function(done) return schemaCall(method, schema, done) end)
        end
    }, {
        __call = function(_, schema, callback) return schemaCall(method, schema, callback) end
    })
end

local function adoptionCall(method, schema, baselineVersion, callback)
    assert(type(schema) == 'table', 'SQLite schema must be a table')
    assert(type(baselineVersion) == 'number' and baselineVersion >= 0 and baselineVersion % 1 == 0,
        'SQLite adoption baseline must be a nonnegative integer')
    assertCallback(callback)
    return adapter[method](nil, schema, baselineVersion, callback, resourceName)
end

for name, exportName in pairs({ adopt = 'sqliteAdoptSchema', planAdoption = 'sqlitePlanSchemaAdoption' }) do
    local method = exportName
    SQLite.Schema[name] = setmetatable({
        await = function(schema, baselineVersion)
            return awaitCall(function(done) return adoptionCall(method, schema, baselineVersion, done) end)
        end
    }, {
        __call = function(_, schema, baselineVersion, callback)
            return adoptionCall(method, schema, baselineVersion, callback)
        end
    })
end

_ENV.SQLite = SQLite
