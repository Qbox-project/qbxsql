-- Import @qbxsql/lib/SQLite.lua before this server script.
-- Each resource gets its own file, so table names need no resource prefix.
local schema = {
    version = 1,
    tables = {
        preferences = {
            columns = {
                license = { type = 'text', primary = true },
                theme = { type = 'text', default = 'dark' }
            }
        }
    }
}

CreateThread(function()
    SQLite.Schema.ensure.await(schema)

    exports('getAdminTheme', function(license)
        return SQLite.scalar.await(
            'SELECT theme FROM preferences WHERE license = ?', { license }
        ) or 'dark'
    end)

    exports('setAdminTheme', function(license, theme)
        assert(theme == 'dark' or theme == 'light', 'Invalid theme')
        SQLite.execute.await([[
            INSERT INTO preferences (license, theme) VALUES (?, ?)
            ON CONFLICT (license) DO UPDATE SET theme = excluded.theme
        ]], { license, theme })
    end)
end)
