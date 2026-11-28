---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Devices: an instance its provider reports gone is now destroyed with confirmation, and that
destruction recorded, before it is rebuilt (a limits recreate records its destroy too). A revoked
background start on the old instance then settles instead of quarantining the device with
`device.recreate_required`. A device that a retirement obligation blocks now says so in the device
view (`retirement`), on the web ("Needs attention" with what helps) and in the Platform tool. The
tool text of that refusal also says that attachments can still be read with Read and file_id.
