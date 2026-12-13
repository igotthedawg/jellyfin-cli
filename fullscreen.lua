-- Terminal outputs draw inside the existing terminal. Let a windowed
-- output handle fullscreen while keeping the same decoder and playhead.
local terminal = mp.get_property("vo")
local enabled = false

mp.observe_property("fullscreen", "bool", function(_, fullscreen)
    if fullscreen == nil or fullscreen == enabled then return end
    enabled = fullscreen
    if fullscreen then
        mp.set_property("vo", "gpu-next,gpu," .. terminal)
    else
        mp.set_property("vo", terminal)
    end
end)
