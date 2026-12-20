---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The Docker production transport runs commands and owns each device's network (core#2312 C4b).
`exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and `kill` go through the agent
supervisor, every agent exec as user `0`. Secure input travels in the v2 stdin frame.
The command uses the proxy IPv4 address from the current inspect.
Service methods answer `capability_missing`. `syncServiceNetwork` stays deny-all. The
stop and kill path still needs no image.

Each instance joins only `cap-device-<device>-net`, an internal bridge without IPv6. Its only way
out is the device's egress proxy `cap-device-<device>-egress`: mount-free, user `1000` and fixed
limits, on the shared egress network and the device network. Its labels carry the network fence
and a digest of its rules, and it is checked by inspect and its health probe before use. Only a
call under the device's exclusive lease republishes the proxy: it refuses a higher published
fence, then deletes the inspected proxy by its Id, creates and starts the new one, checking the
lease before each step and removing what it created if anything fails. While the proxy is missing,
the instance has no egress path. Retiring a device removes its proxy too.

A shared call that finds the proxy different is refused, typed, after inspects alone. The kernel
then makes one exclusive upgrade and republishes the confirmed publication. A read retries once.
`exec`, `startBackground` and `writeFile` record and answer one neutral text, live and on replay:
nothing ran, run the call again. A failed republication is logged and counted
(`capybara.device.network_republishes`). Nothing loops.

The device-engine guard scopes networks the way it scopes mounts. An instance may join only its
own device's network, and the egress proxy only that network and the egress network. Network
creates are limited to those names, with the profile's one driver option and no IPAM choice. It
refuses an Engine older than 26.0.0, which forwards an internal-only container's DNS to external
servers (moby/moby#47589, CVE-2024-29018). It removes a container by Id only for a device's egress
proxy. The kernel route binds container and network names to the dispatch's device.
