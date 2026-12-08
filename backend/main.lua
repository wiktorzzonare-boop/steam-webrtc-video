local millennium = require("millennium")

local function on_load()
    print("[SteamWebRTC] LuaJIT backend laddad")
    millennium.ready()
end

local function on_frontend_loaded()
    print("[SteamWebRTC] Steam UI frontend laddad")
end

local function on_unload()
    print("[SteamWebRTC] Backend avslutad")
end

return {
    on_load = on_load,
    on_frontend_loaded = on_frontend_loaded,
    on_unload = on_unload
}
