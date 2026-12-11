---
"@capybara-hq/testing": patch
---

isolation-load: a zero arrival rate schedules nothing. A capacity step's burst adds no inbound events, and the infinite gap it handed to a timer fired one every millisecond, flooding the control replica until its calls timed out.
