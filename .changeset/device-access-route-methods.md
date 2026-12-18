---
"@capybara-hq/kernel": patch
---

An isolated child's viewer device access methods are brokered for a unary route invocation:
`streamTicket`, `addNetworkHosts`, `answerHandoff`, `grantLoopbackPort`, `revokeLoopbackPort`,
`loopbackPorts`, `siteGrants`, `revokeSiteGrant`, and a panel `request`. They are admitted only
for an org embed caller with a conversation, with no tool or watcher call. Each runs on the host's
scope from the route guard with the viewer read once from the request and a 30 s deadline. The
backend reads the viewer from `DeviceAccessCaller.viewer`, never from AsyncLocalStorage, and under
a route deadline clamps the loopback refresh to 8 s. Only allowlisted `ApiError` codes cross, per
method, as an `ApiError` with a fixed message and the code's status; everything else refuses.
