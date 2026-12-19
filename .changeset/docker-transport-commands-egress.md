---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The Docker production transport runs commands and owns each device's network (core#2312 C4b).
`exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and `kill` go through the agent
supervisor, every agent exec as user `0`. Secure input is refused with `capability_missing`.
Service methods also answer `capability_missing`. `syncServiceNetwork` stays deny-all. The
stop and kill path still needs no image.

Each instance joins only `cap-device-<device>-net`, an internal bridge without IPv6. Its only way
out is the device's egress proxy `cap-device-<device>-egress`: mount-free, user `1000` and fixed
limits, on the shared egress network and the device network. Its labels carry the network fence
and a digest of its rules, and it is checked by inspect and its health probe before use. Only a
call under the device's exclusive lease republishes the proxy: it refuses a higher published
fence, then deletes, creates and starts the proxy. While the proxy is missing, the instance has no
egress path.

A shared call that finds the proxy different is refused, typed, after inspects alone. The kernel
then makes one exclusive upgrade and republishes the confirmed publication. A read retries once.
`exec`, `startBackground` and `writeFile` answer that nothing ran, with the network already
restored for their next try. A failed republication answers that the device's network could not
be restored. Nothing loops.

The device-engine guard scopes networks the way it scopes mounts. An instance may join only its
own device's network, and the egress proxy only that network and the egress network. Network
creates are limited to those names.
