---
description: Find target websites for a client brief (TARGETS) in AU/NZ or other countries and save them as categorized lists in websites/, no web search
argument-hint: <TARGETS> [countries=AU,NZ]
---

Use the `build-target-lists` skill for this brief.

TARGETS = $ARGUMENTS

Our client wants all related emails for these TARGETS in the countries named above (default **Australia (AU)** and **New Zealand (NZ)** when none are given).

Tasks:
1. Find as many related target websites for TARGETS in those countries as possible.
2. Save the unique websites into properly categorized CSV files inside the `websites/` folder.

Constraints:
- There is no cap on the number of sites: collect every matching site the sources have, in each country, without being given a target number.
- Use every website-finding technique this project has, **except web search**.
- Keep token use minimal during discovery, categorization and extraction.
- Analyze TARGETS first, work out the website categories, and ask me to confirm before you pull or write anything.
