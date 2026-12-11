---
name: web-research
description: "Research a question on the web and answer from sources. Use when the user asks about anything current or checkable (news, prices, versions, people in roles, rules, product details, reviews), asks to look something up or compare options, or gives a URL to read."
---

# Web Research

Answer from pages you actually read in this conversation, not from memory, whenever the answer could have changed or the user asked you to look it up.

## Tools

- `web_search`: find candidate pages. Short, specific queries of 2 to 6 words. Run separate searches for separate items instead of one combined query.
- `parse_link` (when present): fetch a page's text. Fastest way to read a result.
- `browser`: Lumina's built-in browser in the side panel. Use `read` when `parse_link` is missing, fails, returns too little, or the page needs JavaScript, a sign-in the user already has, or is a local address. Use `snapshot` before interacting with a page. The user sees these pages, so prefer it when they will want to look along.

## Method

1. Decide what would settle the question: the specific facts, figures or sources needed.
2. Search. Read the most authoritative results, not just the snippets: official sites, primary documents, the maker's docs, reputable outlets. Skip SEO lists and forums unless the user wants opinions.
3. Check anything surprising or load-bearing against a second independent source. When sources disagree, say so and say which is more recent or more authoritative.
4. Stop when every part of the answer rests on something you read. Scale effort to the question: one search for a simple fact, several for a comparison or a recommendation.

## Answer

- Lead with the answer, then the supporting detail.
- Give dates for anything time-sensitive ("as of March 2026").
- Paraphrase; quote only short phrases where the exact wording matters.
- End with a short "Sources:" list of the pages you relied on, as [Title](URL).
- If you could not find something, say so plainly rather than filling the gap from memory.
- In a spoken (voice) turn, drop the links and markdown: name the source in the sentence instead ("according to the manufacturer's site").
