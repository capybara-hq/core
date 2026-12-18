---
"@capybara-hq/kernel": patch
---

Isolated model providers: a model listing's time limit (`models.listTimeoutMs`) leaves out the
lane's cold start, as every other isolated call already does, so the first listing after a lane
starts no longer fails as `agent.model_unavailable`; counted from the ready lane, a listing keeps
its configured limit. A refusal by the isolated model provider names its bounded reason in its
message and in a warning log (#1519).
