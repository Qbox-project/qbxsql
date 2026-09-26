fx_version 'cerulean'
game 'common'

author 'ChatDisabled'
dependency 'qbxsql'
dependency 'qbxsql_sqlite_peer'

server_scripts {
    '@qbxsql/lib/SQLite.lua',
    'server.lua'
}
