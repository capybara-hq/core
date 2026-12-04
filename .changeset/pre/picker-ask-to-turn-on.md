---
"@capybara-hq/capybara": patch
"@capybara-hq/web": patch
---

Members can ask to turn on a model, connector or agent template that is off in their organization,
right where they pick it: the composer's model picker, the agent's model and tools settings and
the template cards show it as unavailable with "Ask to turn on", then "Request sent to organization
admins". Org admins see the status without an ask, and guests see no such entries. The picker
lists refresh as a picker opens, and a decision notice links back to where the item is used.
